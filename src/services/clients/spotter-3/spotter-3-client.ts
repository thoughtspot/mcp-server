import type { AgentConversation } from "@thoughtspot/rest-api-sdk";
import { customAlphabet } from "nanoid";
import { fetchApi } from "../../rest-utils";
import { type ClientContext, ThoughtSpotApiError } from "../../types";

/*
 * Create a Spotter3 conversation
 */
export async function createSpotter3Conversation(
	ctx: ClientContext,
	{
		isSpotterDataSourceDiscoveryEnabled,
		isSpotterChatHistoryEnabled,
		dataSourceId,
	}: {
		isSpotterDataSourceDiscoveryEnabled: boolean;
		isSpotterChatHistoryEnabled: boolean;
		dataSourceId?: string;
	},
): Promise<AgentConversation> {
	const endpoint = "/conversation/v2/";
	const response = await fetchApi(ctx, endpoint, {
		json: {
			context: dataSourceId
				? {
						type: "worksheet",
						worksheet_context: {
							worksheet_id: dataSourceId,
						},
					}
				: {
						type: "empty",
					},
			conv_settings: {
				enable_nls: true,
				enable_why: true,
				enable_spotql: false,
				save_chat_enabled: isSpotterChatHistoryEnabled,
				enable_tool_permissions: false,
				enable_search_datasets:
					isSpotterDataSourceDiscoveryEnabled && !dataSourceId,
				enable_auto_select_dataset:
					isSpotterDataSourceDiscoveryEnabled && !dataSourceId,
				tags: ["mcp-server"],
			},
		},
	});

	if (!response.ok) {
		const errorText = await response.text();
		throw new ThoughtSpotApiError(
			response.status,
			"createSpotter3Conversation",
			errorText,
		);
	}

	const data = (await response.json()) as AgentConversation;
	return data;
}

/*
 * Generator initialized once at module level so the internal buffers and state
 * are pre-computed once and reused across calls — important in streaming scenarios
 * where multiple IDs may be generated in quick succession.
 * This will become optional in future
 */
const generateNanoID = customAlphabet(
	"_-0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ",
	12,
);

/*
 * Send a message to a Spotter3 conversation, with support for a streaming response
 */
export async function sendSpotter3MessageStreaming(
	ctx: ClientContext,
	{
		conversationId,
		message,
	}: {
		conversationId: string;
		message: string;
	},
): Promise<Response> {
	// Encoding for safety, though for valid IDs it should not make a difference
	const endpoint = `/conversation/v2/${encodeURIComponent(conversationId)}/query`;
	const response = await fetchApi(ctx, endpoint, {
		accept: "text/event-stream",
		json: {
			mode: "spotter", // TODO(Rifdhan) support deep analysis mode
			id: generateNanoID(),
			messages: [
				{
					type: "text",
					// TODO(Rifdhan) this will become optional, can remove in the future
					id: Math.random().toString(36).substring(2, 12),
					value: message,
				},
			],
		},
	});

	if (!response.ok) {
		const errorText = await response.text();
		throw new ThoughtSpotApiError(
			response.status,
			"sendSpotter3MessageStreaming",
			errorText,
		);
	}

	return response;
}

/*
 * Load one answer of a Spotter3 conversation again. Its session/generation ids expire
 * (about 8 hours); loading it re-runs the query and returns fresh ids. This is the call
 * the Visual Embed SDK makes when it replays a stored answer.
 */
export async function loadSpotter3Answer(
	ctx: ClientContext,
	{
		conversationId,
		messageId,
	}: {
		conversationId: string;
		messageId: string;
	},
): Promise<{ sessionIdentifier: string; generationNumber: number }> {
	const endpoint = `/conversation/v2/${encodeURIComponent(conversationId)}/message/${encodeURIComponent(messageId)}/load/public`;
	const response = await fetchApi(ctx, endpoint, {
		headers: { "x-requested-by": "ThoughtSpot" },
		json: { type: "TS_ANSWER" },
	});

	if (!response.ok) {
		const errorText = await response.text();
		throw new ThoughtSpotApiError(
			response.status,
			"loadAgentConversationAnswer",
			errorText,
		);
	}

	const data = (await response.json()) as {
		answer?: { session_identifier?: string; generation_number?: number };
	};
	const sessionIdentifier = data.answer?.session_identifier;
	const generationNumber = data.answer?.generation_number;
	if (!sessionIdentifier || generationNumber === undefined) {
		throw new Error("loadAgentConversationAnswer returned no answer session");
	}
	return { sessionIdentifier, generationNumber };
}

/** Thrown when a file's declared size is over the caller's cap, before reading it. */
export class FileTooLargeError extends Error {
	constructor(readonly bytes: number) {
		super(`File is too large (${bytes} bytes)`);
		this.name = "FileTooLargeError";
	}
}

/*
 * Download a file (e.g. CSV/PDF) the agent generated in a Spotter3 conversation. The backend
 * requires the data-download privilege.
 */
export async function downloadSpotter3File(
	ctx: ClientContext,
	{
		conversationId,
		tsFileId,
		maxBytes,
	}: {
		conversationId: string;
		tsFileId: string;
		maxBytes?: number;
	},
): Promise<{ bytes: ArrayBuffer; contentType: string }> {
	const endpoint = `/conversation/v2/${encodeURIComponent(conversationId)}/download/${encodeURIComponent(tsFileId)}`;
	const response = await fetchApi(ctx, endpoint, { accept: "*/*" });

	if (!response.ok) {
		const errorText = await response.text();
		throw new ThoughtSpotApiError(
			response.status,
			"downloadAgentFile",
			errorText,
		);
	}

	// Fail before buffering a file that is declared too large
	const declaredBytes = Number(response.headers.get("content-length"));
	if (maxBytes !== undefined && declaredBytes > maxBytes) {
		await response.body?.cancel();
		throw new FileTooLargeError(declaredBytes);
	}

	return {
		bytes: await readBodyWithCap(response, maxBytes),
		contentType:
			response.headers.get("content-type") ?? "application/octet-stream",
	};
}

// The declared length can be missing or wrong, so stop reading once past the cap
async function readBodyWithCap(
	response: Response,
	maxBytes: number | undefined,
): Promise<ArrayBuffer> {
	const reader = response.body?.getReader();
	if (maxBytes === undefined || !reader) {
		return response.arrayBuffer();
	}
	const chunks: Uint8Array[] = [];
	let total = 0;
	while (true) {
		const { done, value } = await reader.read();
		if (done) {
			break;
		}
		total += value.byteLength;
		if (total > maxBytes) {
			await reader.cancel();
			throw new FileTooLargeError(total);
		}
		chunks.push(value);
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes.buffer;
}
