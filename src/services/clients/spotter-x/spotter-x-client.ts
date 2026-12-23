import type { AgentConversation } from "@thoughtspot/rest-api-sdk";
import {
	type ApiRequestOptions,
	fetchApi,
	generateRequestId,
} from "../../rest-utils";
import {
	type ClientContext,
	type LiveboardContext,
	ThoughtSpotApiError,
} from "../../types";

// SpotterX requests omit the org header
function spotterXRequestOptions(): ApiRequestOptions {
	return {
		scopeToOrg: false,
		requestId: generateRequestId(),
	};
}

/*
 * Create a SpotterX conversation
 */
export async function createSpotterXConversation(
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
	const endpoint = "/agents/v1/agents/spotterx/sessions";
	const response = await fetchApi(ctx, endpoint, {
		...spotterXRequestOptions(),
		// Names this server as the request origin, so the warehouse queries behind the
		// session's answers can be attributed to MCP traffic. The detail carries the
		// downstream client's User-Agent, verbatim
		headers: {
			"x-ba-request-origin": "mcp",
			...(ctx.userAgent && { "x-ba-request-origin-detail": ctx.userAgent }),
		},
		json: {
			user_id: ctx.userId,
			tenant_id: ctx.tenantId,
			org_id: ctx.orgId,
			saved: isSpotterChatHistoryEnabled,
			// Keeps these chats out of the Spotter UI's chat lists, which filter by object
			// type. They stay persisted and can still be fetched through the API
			object_type: "mcp",
			labels: { client: "mcp-server" },
			settings_override: {
				map: {
					connector_tool_approvals: false,
					enable_spotql: false,
					enable_dataset_search:
						isSpotterDataSourceDiscoveryEnabled && !dataSourceId,
					gen_ui_summary: false,
				},
			},
			...(dataSourceId && { context: { dataset_ids: [dataSourceId] } }),
		},
	});

	if (!response.ok) {
		const errorText = await response.text();
		throw new ThoughtSpotApiError(
			response.status,
			"createSpotterXConversation",
			errorText,
		);
	}

	const data: any = await response.json();
	const conversationId = data?.session?.id ?? data?.id;
	if (!conversationId) {
		throw new Error("Could not extract session id from response.");
	}
	return { conversation_id: conversationId } as AgentConversation;
}

/*
 * Send a message to a SpotterX conversation, with support for a streaming response
 */
export async function sendSpotterXMessageStreaming(
	ctx: ClientContext,
	{
		conversationId,
		message,
		liveboardContext,
	}: {
		conversationId: string;
		message: string;
		liveboardContext?: LiveboardContext;
	},
): Promise<Response> {
	// Encoding for safety, though for valid IDs it should not make a difference
	const endpoint = `/agents/v1/agents/spotterx/sessions/${encodeURIComponent(conversationId)}/query?alt=sse`;
	const response = await fetchApi(ctx, endpoint, {
		...spotterXRequestOptions(),
		accept: "text/event-stream",
		json: {
			input: { parts: [{ text_part: { text: message } }] },
			enabled_connectors: [],
			extra_headers: {
				map: {
					// API expects raw hostname (no https:// or www.)
					"x-ba-ts-host": new URL(ctx.instanceUrl).host,
				},
			},
			...(liveboardContext && {
				context_delta: {
					liveboard_in_context: true,
					liveboard_bach_session_map: {
						[liveboardContext.liveboardId]: {
							sessionId: liveboardContext.bachSession.transactionId,
							genNo: Number(liveboardContext.bachSession.generationNumber),
							answer_map: {},
						},
					},
				},
			}),
		},
	});

	if (!response.ok) {
		const errorText = await response.text();
		throw new ThoughtSpotApiError(
			response.status,
			"sendSpotterXMessageStreaming",
			errorText,
		);
	}

	return response;
}

// Artifact namespaces addressable through the agents gateway. The server takes the enum
// name, and an unspecified category silently resolves to FILES, so it is always sent
export type SpotterXArtifactCategory = "ASSETS";

/*
 * Fetch the content of a SpotterX session artifact as text. Artifacts are addressed by
 * session id alone, not under the /agents/spotterx prefix. The gateway answers either with
 * the raw bytes or with a JSON envelope whose `data` (or `data_b64`) is base64.
 */
export async function fetchSpotterXArtifact(
	ctx: ClientContext,
	{
		conversationId,
		filename,
		category,
	}: {
		conversationId: string;
		filename: string;
		category: SpotterXArtifactCategory;
	},
): Promise<string> {
	const endpoint = `/agents/v1/sessions/${encodeURIComponent(conversationId)}/artifacts/${encodeURIComponent(filename)}?category=${category}`;
	const response = await fetchApi(ctx, endpoint, spotterXRequestOptions());

	if (!response.ok) {
		const errorText = await response.text();
		throw new ThoughtSpotApiError(
			response.status,
			"fetchSpotterXArtifact",
			errorText,
		);
	}

	// Media types are case-insensitive
	if (
		!response.headers
			.get("content-type")
			?.toLowerCase()
			.includes("application/json")
	) {
		return await response.text();
	}
	const envelope = (await response.json()) as {
		data?: string;
		data_b64?: string;
	};
	const base64 = envelope.data_b64 ?? envelope.data;
	if (!base64) {
		throw new Error(`SpotterX artifact ${filename} has no content`);
	}
	return Buffer.from(base64, "base64").toString("utf8");
}

/*
 * Fetch the recipe SpotterX stored for an answer, which remintSpotterXAnswer rebuilds it
 * from. Keyed by the answer's original session id and generation number.
 */
export async function fetchSpotterXAnswerRecipe(
	ctx: ClientContext,
	{
		conversationId,
		sessionId,
		genNo,
	}: { conversationId: string; sessionId: string; genNo: number },
): Promise<unknown> {
	const recipeText = await fetchSpotterXArtifact(ctx, {
		conversationId,
		filename: `recipe-${sessionId}-${genNo}-json`,
		category: "ASSETS",
	});
	return JSON.parse(recipeText);
}

/** The ids to read an answer with */
export interface SpotterXAnswerIds {
	sessionIdentifier: string;
	generationNumber: number;
}

/** The id a SpotterX session keeps an answer under, from the ids it was first made with */
export function spotterXAnswerRefId(sessionId: string, genNo: number): string {
	return `answer-${sessionId}-${genNo}`;
}

/*
 * The answers of a SpotterX session that were edited after they were made, by the id the
 * session keeps them under (see `spotterXAnswerRefId`), with the ids they have now.
 *
 * A session keeps each answer as an artifact. Editing one (in Spotter or in an MCP answer
 * frame) points the artifact at the edited answer and raises its version, while the
 * artifact keeps its id. Reading the session runs no query. A session from before answers
 * were kept as artifacts has none, so nothing in it counts as edited.
 */
export async function fetchSpotterXEditedAnswers(
	ctx: ClientContext,
	{ conversationId }: { conversationId: string },
): Promise<Map<string, SpotterXAnswerIds>> {
	const endpoint = `/agents/v1/agents/spotterx/sessions/${encodeURIComponent(conversationId)}`;
	const response = await fetchApi(ctx, endpoint, {
		...spotterXRequestOptions(),
		// As for a Spotter 3 conversation: a hung read must not hold up get_data. The
		// caller falls back to the ids it already has.
		signal: AbortSignal.timeout(10_000),
	});

	if (!response.ok) {
		const errorText = await response.text();
		throw new ThoughtSpotApiError(
			response.status,
			"fetchSpotterXEditedAnswers",
			errorText,
		);
	}

	const body = (await response.json()) as {
		session?: { state?: { artifacts?: unknown } };
	};
	const artifacts = body?.session?.state?.artifacts;
	const edited = new Map<string, SpotterXAnswerIds>();
	if (!artifacts || typeof artifacts !== "object") {
		return edited;
	}
	for (const [refId, entry] of Object.entries(artifacts)) {
		const { artifact_type, version, ref } = (entry ?? {}) as {
			artifact_type?: unknown;
			version?: unknown;
			ref?: { session_id?: unknown; gen_no?: unknown };
		};
		if (
			artifact_type === "answer" &&
			typeof version === "number" &&
			version > 1 &&
			typeof ref?.session_id === "string" &&
			typeof ref.gen_no === "number"
		) {
			edited.set(refId, {
				sessionIdentifier: ref.session_id,
				generationNumber: ref.gen_no,
			});
		}
	}
	return edited;
}

/*
 * A remint refused because the user can no longer access the answer's data model, the one
 * remint failure the user can act on
 */
export class SpotterXAnswerAccessDeniedError extends ThoughtSpotApiError {
	constructor(status: number, body: string) {
		super(status, "remintSpotterXAnswer", body);
		this.name = "SpotterXAnswerAccessDeniedError";
	}
}

function remintErrorCode(body: string): string | undefined {
	try {
		return JSON.parse(body)?.error_code;
	} catch {
		return undefined;
	}
}

/*
 * Rebuild an expired SpotterX answer from its stored recipe (see fetchSpotterXAnswerRecipe).
 * Re-runs the query and returns fresh session/generation ids.
 */
export async function remintSpotterXAnswer(
	ctx: ClientContext,
	{ recipe }: { recipe: unknown },
): Promise<{ sessionIdentifier: string; generationNumber: number }> {
	const response = await fetchApi(ctx, "/conversation/v2/answer/remint", {
		headers: {
			"x-requested-by": "ThoughtSpot",
			// Same origin as on session create; this call does not go through the base agent
			"x-ba-request-origin": "mcp",
		},
		json: recipe,
	});

	if (!response.ok) {
		const errorText = await response.text();
		if (remintErrorCode(errorText) === "WORKSHEET_NOT_FOUND") {
			throw new SpotterXAnswerAccessDeniedError(response.status, errorText);
		}
		throw new ThoughtSpotApiError(
			response.status,
			"remintSpotterXAnswer",
			errorText,
		);
	}

	const data = (await response.json()) as {
		session_id?: string;
		gen_no?: number;
	};
	if (!data.session_id || data.gen_no === undefined) {
		throw new Error("remintSpotterXAnswer returned no answer session");
	}
	return { sessionIdentifier: data.session_id, generationNumber: data.gen_no };
}
