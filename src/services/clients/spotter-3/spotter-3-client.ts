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

/**
 * How deep the walk in `fetchSpotter3EditedMessageIds` goes into the conversation. Far
 * deeper than a real conversation nests, and well short of overflowing the stack.
 */
const MAX_CONVERSATION_DEPTH = 1000;

/*
 * The ids of the messages in a Spotter3 conversation that have more than one version.
 * Editing an answer (in Spotter or in an MCP answer frame) saves the edit as a new version
 * of its message, so these are the answers that may have changed since they were handed
 * out. Reading the conversation does not run any query, unlike loading an answer.
 */
export async function fetchSpotter3EditedMessageIds(
	ctx: ClientContext,
	{ conversationId }: { conversationId: string },
): Promise<Set<string>> {
	const endpoint = `/conversation/v2/${encodeURIComponent(conversationId)}`;
	const response = await fetchApi(ctx, endpoint, {
		headers: { "x-requested-by": "ThoughtSpot" },
	});

	if (!response.ok) {
		const errorText = await response.text();
		throw new ThoughtSpotApiError(
			response.status,
			"getAgentConversation",
			errorText,
		);
	}

	// Messages sit in a tree of nodes (one branch per edit of a user prompt), so walk
	// all of it rather than assume where they are, down to a fixed depth so an odd
	// response cannot overflow the stack.
	const edited = new Set<string>();
	const visit = (value: unknown, depth = 0) => {
		if (depth > MAX_CONVERSATION_DEPTH) return;
		if (Array.isArray(value)) {
			for (const item of value) visit(item, depth + 1);
			return;
		}
		if (!value || typeof value !== "object") return;
		const { id, versions } = value as { id?: unknown; versions?: unknown };
		if (
			typeof id === "string" &&
			Array.isArray(versions) &&
			versions.length > 1
		) {
			edited.add(id);
		}
		for (const child of Object.values(value)) visit(child, depth + 1);
	};
	visit(await response.json());
	return edited;
}

/** A file in a Spotter 3 conversation, as `code_execution_files` lists it. */
export interface Spotter3ConversationFile {
	ts_file_id?: string;
	display_name?: string;
	file_type?: string;
	created_at?: string;
	expired?: boolean;
}

/*
 * The files the Analytics Agent has produced in a Spotter 3 conversation, across all of
 * its turns. The conversation lists them in `code_execution_files`, keyed by file id.
 */
export async function fetchSpotter3ConversationFiles(
	ctx: ClientContext,
	{ conversationId }: { conversationId: string },
): Promise<Spotter3ConversationFile[]> {
	const endpoint = `/conversation/v2/${encodeURIComponent(conversationId)}`;
	const response = await fetchApi(ctx, endpoint, {
		headers: { "x-requested-by": "ThoughtSpot" },
	});

	if (!response.ok) {
		const errorText = await response.text();
		throw new ThoughtSpotApiError(
			response.status,
			"getAgentConversation",
			errorText,
		);
	}

	const body = (await response.json()) as {
		code_execution_files?: unknown;
	};
	const files = body?.code_execution_files;
	if (!files || typeof files !== "object") {
		return [];
	}
	return Object.values(files).filter(
		(file): file is Spotter3ConversationFile =>
			!!file && typeof file === "object",
	);
}
