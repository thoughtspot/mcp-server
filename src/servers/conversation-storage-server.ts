import { isBoolean } from "lodash";
import type {
	Message,
	RawMessage,
	StreamingMessagesState,
} from "../services/types";
import { parseFileId } from "../streaming-utils";

const DEFAULT_TTL_MS = 30 * 60 * 1000; // 30 minutes
const STORAGE_BATCH_SIZE = 127; // Cloudflare DO bulk get/put limit is 128, we use 127 to be safe

const MESSAGE_KEY_PREFIX = "message-";
const IS_DONE_KEY = "is-done";
const WRITE_BOOKMARK_KEY = "write-bookmark";
const READ_BOOKMARK_KEY = "read-bookmark";

// Opaque per-conversation scalar state, stored as a single blob alongside the message stream. Used
// by flows that must carry state between calls (the Spotter Model session's transaction id and
// generation working set); the message stream itself is unaffected.
const SESSION_STATE_KEY = "session-state";

// The files this user was shown in this conversation (upstream file ids), and
// when that record lapses. get_file accepts only a file named here, so a caller
// cannot read a file from a conversation that is not theirs. The record
// outlives the 30-minute message expiry, so a file stays readable later.
const FILES_KEY = "files";
const FILES_RETAIN_UNTIL_KEY = "files-retain-until";
const FILE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

/**
 * A Durable Object that stores streaming conversation messages and exposes them over HTTP.
 *
 * Each instance corresponds to a single conversation. This means we don't need to use the
 * conversationId internally, instead it is used to route to a unique instance per conversation.
 * The parent DurableObject routes requests here via /storage/<conversation-id>, and this DO
 * handles the following sub-routes:
 *
 *   POST  /storage/<conversation-id>/initialize —> initializeConversation
 *   POST  /storage/<conversation-id>/append     —> appendMessagesAndRestartTtl
 *   GET   /storage/<conversation-id>/messages   —> getNewMessagesAndUpdateBookmark
 *   POST  /storage/<conversation-id>/state      —> putSessionState
 *   GET   /storage/<conversation-id>/state      —> getSessionState
 *   GET   /storage/<conversation-id>/files      —> getFiles
 */
export class ConversationStorageServerSQLite {
	private conversationId = "";

	constructor(
		private state: DurableObjectState,
		private env: Env,
	) {}

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		// Strip the /storage/<conversation-id> prefix; remaining path is the operation
		// e.g. /storage/abc123/initialize -> /initialize
		const parts = url.pathname.split("/");
		// parts: ["", "storage", "<conversationId>", "<operation>"]
		this.conversationId = parts[2];
		const operation = parts[3] ?? "";

		try {
			switch (`${request.method} /${operation}`) {
				case "POST /initialize": {
					await this.initializeConversation();
					return Response.json({ ok: true });
				}

				case "POST /append": {
					const body = (await request.json()) as StreamingMessagesState;
					await this.appendMessagesAndRestartTtl(body.messages, body.isDone);
					return Response.json({ ok: true });
				}

				case "GET /messages": {
					const state = await this.getNewMessagesAndUpdateBookmark();
					return Response.json(state);
				}

				case "POST /state": {
					const body = await request.json();
					await this.putSessionState(body);
					return Response.json({ ok: true });
				}

				case "GET /state": {
					const state = await this.getSessionState();
					return Response.json(state);
				}

				case "GET /files": {
					return Response.json(await this.getFiles());
				}

				default:
					return new Response("Not Found", { status: 404 });
			}
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			console.error(
				`Error handling conversation storage request for conversation ${this.conversationId}:`,
				message,
			);
			return Response.json({ error: message }, { status: 500 });
		}
	}

	/*
	 * Initialize the conversation. This can be a brand new conversation, or it can be priming an
	 * existing conversation which is already marked done for a followup message. We never delete
	 * messages in the conversation, instead the next messages begin at the existing bookmark.
	 */
	private async initializeConversation(): Promise<void> {
		const existingIsDone = await this.state.storage.get<boolean>(IS_DONE_KEY);
		if (isBoolean(existingIsDone) && !existingIsDone) {
			throw new Error(
				`Conversation ${this.conversationId} already exists and is not marked done`,
			);
		}

		await this.state.storage.put<boolean>(IS_DONE_KEY, false);
		await this.restartTtl();
	}

	/*
	 * Append new messages to the conversation, starting at the current state of WRITE_BOOKMARK and
	 * saving the new state of WRITE_BOOKMARK after. Writes are done un bulk, but batched if there
	 * are too many operations. The isDone flag is always in the last batch, so that any reader
	 * will never think the conversation is done before all messages have been written.
	 */
	private async appendMessagesAndRestartTtl(
		newMessages: (Message | RawMessage)[],
		isDone = false,
	): Promise<void> {
		const existingIsDone = await this.state.storage.get<boolean>(IS_DONE_KEY);
		if (!isBoolean(existingIsDone)) {
			throw new Error(`Conversation ${this.conversationId} not found`);
		}
		if (existingIsDone) {
			throw new Error(
				`Cannot append messages to conversation ${this.conversationId} marked done`,
			);
		}

		let idx = (await this.state.storage.get<number>(WRITE_BOOKMARK_KEY)) ?? 0;
		const entriesToStore = {} as Record<
			string,
			Message | RawMessage | number | boolean | string[]
		>;
		for (const message of newMessages) {
			entriesToStore[`${MESSAGE_KEY_PREFIX}${idx}`] = message;
			idx++;
		}
		entriesToStore[WRITE_BOOKMARK_KEY] = idx;

		if (isDone) {
			entriesToStore[IS_DONE_KEY] = true;
		}

		// A simplified `file` update and a raw update that announces a file both
		// carry the file id at the top level. Only SpotterX files are checked against
		// this record; the Spotter 3 route checks the caller itself.
		const newFiles = newMessages.flatMap((message) => {
			const fileId = (message as { file_id?: unknown }).file_id;
			const file = typeof fileId === "string" ? parseFileId(fileId) : undefined;
			return file?.source === "spotterx" ? [file.tsFileId] : [];
		});
		if (newFiles.length > 0) {
			const files = await this.getFiles();
			entriesToStore[FILES_KEY] = [...new Set([...files, ...newFiles])];
			entriesToStore[FILES_RETAIN_UNTIL_KEY] = Date.now() + FILE_RETENTION_MS;
		}

		// Perform all writes in batches, then restart TTL
		await this.putInBatches(entriesToStore);
		await this.restartTtl();
	}

	/*
	 * Retrieve all new messages since the last time this was called. We use a READ_BOOKMARK to
	 * track the index of the last returned message, and update it when returning new messages. We
	 * use WRITE_BOOKMARK to know up to which index new messages have been written.
	 */
	private async getNewMessagesAndUpdateBookmark(): Promise<StreamingMessagesState> {
		const [isDone, readBookmark, writeBookmark] =
			await this.getIsDoneAndReadWriteBookmarks();
		if (!isBoolean(isDone)) {
			throw new Error(`Conversation ${this.conversationId} not found`);
		}

		const keys = [];
		for (let i = readBookmark; i < writeBookmark; i++) {
			keys.push(MESSAGE_KEY_PREFIX + i);
		}

		const newMessages: (Message | RawMessage)[] = [];
		const messagesMap = await this.getInBatches<Message | RawMessage>(keys);
		for (let i = readBookmark; i < writeBookmark; i++) {
			const message = messagesMap.get(MESSAGE_KEY_PREFIX + i);
			if (!message) {
				console.warn(
					`Expected message at index ${i} for conversation ${this.conversationId} not found`,
					{ readBookmark, writeBookmark },
				);
				continue;
			}
			newMessages.push(message);
		}

		await this.state.storage.put<number>(READ_BOOKMARK_KEY, writeBookmark);

		return {
			messages: newMessages,
			isDone,
		};
	}

	// Store this conversation's scalar state as a single opaque blob and restart the TTL. The DO does
	// not interpret the payload; the caller owns its shape.
	private async putSessionState(state: unknown): Promise<void> {
		await this.state.storage.put<unknown>(SESSION_STATE_KEY, state);
		await this.restartTtl();
	}

	// The upstream ids of the files shown to this user in this conversation.
	private async getFiles(): Promise<string[]> {
		return (await this.state.storage.get<string[]>(FILES_KEY)) ?? [];
	}

	// Retrieve the conversation's scalar state, or null if never stored / expired.
	private async getSessionState(): Promise<unknown | null> {
		const state = await this.state.storage.get<unknown>(SESSION_STATE_KEY);
		return state ?? null;
	}

	/*
	 * Perform bulk get operations in batches up to STORAGE_BATCH_SIZE
	 */
	private async getInBatches<T>(keys: string[]): Promise<Map<string, T>> {
		const result = new Map<string, T>();
		for (let i = 0; i < keys.length; i += STORAGE_BATCH_SIZE) {
			const batch = keys.slice(i, i + STORAGE_BATCH_SIZE);
			const batchResult = await this.state.storage.get<T>(batch);
			for (const [k, v] of batchResult) {
				result.set(k, v);
			}
		}
		return result;
	}

	/*
	 * Perform bulk put operations in batches up to STORAGE_BATCH_SIZE
	 */
	private async putInBatches(entries: Record<string, unknown>): Promise<void> {
		const keys = Object.keys(entries);
		for (let i = 0; i < keys.length; i += STORAGE_BATCH_SIZE) {
			const batchKeys = keys.slice(i, i + STORAGE_BATCH_SIZE);
			const batch = Object.fromEntries(batchKeys.map((k) => [k, entries[k]]));
			await this.state.storage.put(batch);
		}
	}

	/*
	 * Restart TTL timer by canceling any old alarm and scheduling a new one for DEFAULT_TTL_MS
	 */
	private async restartTtl(): Promise<void> {
		await this.state.storage.deleteAlarm();
		await this.state.storage.setAlarm(Date.now() + DEFAULT_TTL_MS);
	}

	async alarm(): Promise<void> {
		const [files, retainUntil] = await Promise.all([
			this.getFiles(),
			this.state.storage.get<number>(FILES_RETAIN_UNTIL_KEY),
		]);
		const keepFiles =
			files.length > 0 &&
			typeof retainUntil === "number" &&
			Date.now() < retainUntil;

		// Check for any abnormalities in the state prior to deleting
		const [isDone, readBookmark, writeBookmark] =
			await this.getIsDoneAndReadWriteBookmarks();
		// Only the file record is left: its retention ended or this is its alarm.
		if (!isBoolean(isDone) && files.length > 0) {
			if (keepFiles) {
				await this.state.storage.setAlarm(retainUntil);
			} else {
				await this.state.storage.deleteAll();
			}
			return;
		}
		if (!isBoolean(isDone) || !isDone) {
			console.warn(
				`Conversation ${this.conversationId} expired without being marked done`,
				{
					isDone,
					readBookmark,
					writeBookmark,
				},
			);
		}
		if (writeBookmark !== readBookmark) {
			console.warn(
				`Conversation ${this.conversationId} expired with unread messages`,
				{
					isDone,
					readBookmark,
					writeBookmark,
				},
			);
		}

		// Delete everything in storage, except the file record while it is retained
		await this.state.storage.deleteAll();
		if (keepFiles) {
			await this.state.storage.put({
				[FILES_KEY]: files,
				[FILES_RETAIN_UNTIL_KEY]: retainUntil,
			});
			await this.state.storage.setAlarm(retainUntil);
		}
	}

	/*
	 * Retrieve 3 fields from storage in one transaction: isDone, readBookmark, and writeBookmark
	 */
	async getIsDoneAndReadWriteBookmarks(): Promise<
		[boolean | undefined, number, number]
	> {
		const result = await this.state.storage.get<boolean | number>([
			IS_DONE_KEY,
			READ_BOOKMARK_KEY,
			WRITE_BOOKMARK_KEY,
		]);
		return [
			result.get(IS_DONE_KEY) as boolean,
			(result.get(READ_BOOKMARK_KEY) as number) ?? 0,
			(result.get(WRITE_BOOKMARK_KEY) as number) ?? 0,
		];
	}
}
