import type { AgentConversation } from "@thoughtspot/rest-api-sdk";
import { customAlphabet } from "nanoid";
import { fetchApi } from "../../rest-utils";
import { type ClientContext, ThoughtSpotApiError } from "../../types";
import {
	AnalystAccessDeniedError,
	AnalystNotFoundError,
} from "../analysts/analysts-client";

function errorCode(body: string): string | undefined {
	try {
		const parsed = JSON.parse(body);
		return parsed?.error_code ?? parsed?.detail?.error_code;
	} catch {
		return undefined;
	}
}

// Upstream (convex chat_service.py `_apply_spot_context`): on create, a missing spot is always a
// 400 BadRequestError "Spot <id> not found" (no error_code, never a 404). A 400 "Failed to load
// spot <id>" is a store failure, not a missing Analyst. Match only the id we sent.
const isAnalystNotFound = (
	status: number,
	errorText: string,
	analystId: string,
) =>
	status === 400 &&
	errorText.toLowerCase().includes(`spot ${analystId} not found`.toLowerCase());

/*
 * Create a Spotter3 conversation
 */
export async function createSpotter3Conversation(
	ctx: ClientContext,
	{
		isSpotterDataSourceDiscoveryEnabled,
		isSpotterChatHistoryEnabled,
		dataSourceId,
		analystId,
	}: {
		isSpotterDataSourceDiscoveryEnabled: boolean;
		isSpotterChatHistoryEnabled: boolean;
		dataSourceId?: string;
		// When set, the conversation runs on this Analyst ("spot" in convex) for its whole life. A
		// bound Analyst is scoped to its own data sources, so discovery is off (matches the in-app
		// Analyst chat).
		analystId?: string;
	},
): Promise<AgentConversation> {
	const endpoint = "/conversation/v2/";
	const enableDatasetDiscovery =
		isSpotterDataSourceDiscoveryEnabled && !dataSourceId && !analystId;
	const response = await fetchApi(ctx, endpoint, {
		json: {
			...(analystId && { spot_ids: [analystId] }),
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
				enable_search_datasets: enableDatasetDiscovery,
				enable_auto_select_dataset: enableDatasetDiscovery,
				tags: ["mcp-server"],
			},
		},
	});

	if (!response.ok) {
		const errorText = await response.text();
		if (analystId) {
			if (isAnalystNotFound(response.status, errorText, analystId)) {
				throw new AnalystNotFoundError(
					response.status,
					"createSpotter3Conversation",
					errorText,
				);
			}
			if (
				response.status === 403 &&
				errorCode(errorText) === "SPOT_ACCESS_DENIED"
			) {
				throw new AnalystAccessDeniedError(
					response.status,
					"createSpotter3Conversation",
					errorText,
				);
			}
		}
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
