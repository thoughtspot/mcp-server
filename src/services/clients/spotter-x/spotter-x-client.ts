import type { AgentConversation } from "@thoughtspot/rest-api-sdk";
import {
	type ApiRequestOptions,
	fetchApi,
	generateRequestId,
} from "../../rest-utils";
import {
	type AnswerSessionIds,
	type ClientContext,
	type LiveboardContext,
	ThoughtSpotApiError,
} from "../../types";
import {
	AnalystAccessDeniedError,
	AnalystNotFoundError,
} from "../analysts/analysts-client";

// SpotterX requests omit the org header
function spotterXRequestOptions(): ApiRequestOptions {
	return {
		scopeToOrg: false,
		requestId: generateRequestId(),
	};
}

// SpotterX reports an Analyst failure with a plain-text message that names the Analyst. It has no
// error_code, so match the narrowest message, with the id we sent.
function analystNotFoundMessage(analystId: string): string {
	return `analyst "${analystId}" not found`;
}

function analystAccessDeniedMessage(analystId: string): string {
	return `access to analyst "${analystId}" denied`;
}

/*
 * Create a SpotterX conversation. With `analystId` the session is bound to a saved Analyst: its
 * instructions, data sources and connectors are applied server-side and access is enforced here
 * (404 when unknown, 403 when not permitted), so no data source or settings are sent.
 */
export async function createSpotterXConversation(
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
		analystId?: string;
	},
): Promise<AgentConversation> {
	const endpoint = analystId
		? "/agents/v1/sessions/analyst-sessions"
		: "/agents/v1/agents/spotterx/sessions";
	const response = await fetchApi(ctx, endpoint, {
		...spotterXRequestOptions(),
		// Names this server as the request origin, so the warehouse queries behind the
		// session's answers can be attributed to MCP traffic. The detail carries the
		// downstream client's User-Agent, verbatim
		headers: {
			"x-ba-request-origin": "mcp",
			...(ctx.userAgent && { "x-ba-request-origin-detail": ctx.userAgent }),
		},
		// CreateAnalystSessionRequest accepts no settings_override or labels, so an Analyst
		// session relies on the server's defaults for them.
		json: analystId
			? { analyst_id: analystId, saved: isSpotterChatHistoryEnabled }
			: {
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
		if (analystId) {
			if (
				response.status === 404 &&
				errorText.includes(analystNotFoundMessage(analystId))
			) {
				throw new AnalystNotFoundError(
					response.status,
					"createSpotterXConversation",
					errorText,
				);
			}
			if (
				response.status === 403 &&
				errorText.includes(analystAccessDeniedMessage(analystId))
			) {
				throw new AnalystAccessDeniedError(
					response.status,
					"createSpotterXConversation",
					errorText,
				);
			}
		}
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

// The response has the chat's whole event log, so a long chat takes a while. Still short enough
// to leave time for rebuilding the answer within create_dashboard's limit for loading answers
const AGENT_SESSION_TIMEOUT_MS = 20_000;

/** An answer as its agent session keeps it. Any field may be missing */
export interface SpotterXAnswerArtifact {
	version?: number;
	// Names of the stored files that belong to this version, its recipe among them
	assets?: string[];
}

/*
 * Fetch the artifacts a SpotterX session keeps, by artifact id. Its answers are among them.
 */
export async function fetchSpotterXAnswerArtifacts(
	ctx: ClientContext,
	{ conversationId }: { conversationId: string },
): Promise<Record<string, SpotterXAnswerArtifact>> {
	const endpoint = `/agents/v1/agents/spotterx/sessions/${encodeURIComponent(conversationId)}`;
	try {
		const response = await fetchApi(ctx, endpoint, {
			...spotterXRequestOptions(),
			signal: AbortSignal.timeout(AGENT_SESSION_TIMEOUT_MS),
		});

		if (!response.ok) {
			const errorText = await response.text();
			throw new ThoughtSpotApiError(
				response.status,
				"fetchSpotterXAnswerArtifacts",
				errorText,
			);
		}

		const data = (await response.json()) as {
			session?: {
				state?: { artifacts?: Record<string, SpotterXAnswerArtifact> };
			};
		} | null;
		if (!data?.session) {
			throw new Error("fetchSpotterXAnswerArtifacts returned no session");
		}
		return data.session.state?.artifacts ?? {};
	} catch (error) {
		// The signal's own message says neither what timed out nor after how long
		if ((error as Error)?.name === "TimeoutError") {
			throw new Error(
				`Reading the Analytics Agent session timed out after ${AGENT_SESSION_TIMEOUT_MS / 1000}s`,
				{ cause: error },
			);
		}
		throw error;
	}
}

/*
 * Fetch the recipe SpotterX stored for one version of an answer, which remintSpotterXAnswer
 * rebuilds it from.
 */
export async function fetchSpotterXAnswerRecipe(
	ctx: ClientContext,
	{
		conversationId,
		recipeName,
	}: { conversationId: string; recipeName: string },
): Promise<unknown> {
	const recipeText = await fetchSpotterXArtifact(ctx, {
		conversationId,
		filename: recipeName,
		category: "ASSETS",
	});
	return JSON.parse(recipeText);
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
 * Rebuild a SpotterX answer from its stored recipe (see fetchSpotterXAnswerRecipe).
 * Re-runs the query and returns fresh session/generation ids.
 */
export async function remintSpotterXAnswer(
	ctx: ClientContext,
	{ recipe }: { recipe: unknown },
): Promise<AnswerSessionIds> {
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
