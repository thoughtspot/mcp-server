export interface DataSource {
	name: string;
	id: string;
	description: string;
}

// Connection details shared by the custom (non-SDK) handlers
export interface ClientContext {
	instanceUrl: string;
	token: string;
	tenantId: string;
	orgId: string;
	userId: string;
	// Verbatim User-Agent of the inbound MCP client request, when known
	userAgent?: string;
}

// Error from a ThoughtSpot HTTP call, carrying the numeric status so callers can
// branch on it (e.g. 401/403 = no access) instead of parsing message strings.
// The response body is kept off `message` so it can't leak into logs/responses.
export class ThoughtSpotApiError extends Error {
	constructor(
		readonly status: number,
		operation: string,
		readonly body?: string,
	) {
		super(`${operation} failed with status ${status}`);
		this.name = "ThoughtSpotApiError";
	}
}

export interface DataSourceSuggestion {
	confidence: number;
	header: {
		description: string;
		displayName: string;
		guid: string;
	};
	llmReasoning: string;
}

export interface DataSourceSuggestionResponse {
	dataSources: DataSourceSuggestion[];
}

export interface Org {
	id: number;
	name: string;
	description?: string;
}

/**
 * Session info as returned by /prism/preauth/info (the `info` object). Only the fields we read
 * are typed; the rest of the response is still present on the object
 */
export interface SessionInfo {
	userGUID: string;
	userName: string;
	releaseVersion: string;
	currentOrgId: string;
	privileges: any;
	configInfo: {
		selfClusterName: string;
		selfClusterId: string;
		mixpanelConfig: {
			production: boolean;
			devSdkKey: string;
			prodSdkKey: string;
		};
		enableSpotterDataSourceDiscovery?: boolean;
		orgsConfiguration?: {
			enabled?: boolean;
		};
		showSpotterPastConversations?: boolean;
		isSpotterXEnabled?: boolean;
		isInsightTileEnabled?: boolean;
		/** Stored as a string in Callosum; "inherit" follows SpotterViz. */
		isChartSkillsEnabled?: "true" | "false" | "inherit";
		/** SpotterViz ("SpotterViz on Liveboard") for the current org. */
		enableKaiosAgent?: boolean;
		/** RBAC v2: Liveboard create/edit needs CAN_CREATE_LIVEBOARD. */
		liveboardRBACPrivilegesV2Enabled?: boolean;
	};
}

export enum SpotterResponseFormat {
	SIMPLIFIED = "SIMPLIFIED",
	RAW = "RAW",
}

export interface BaseMessage {
	is_thinking: boolean;
}

export interface TextMessage extends BaseMessage {
	type: "text" | "text_chunk" | "step_notification";
	text: string;
}

// A question the agent needs the user to answer before it can continue. The user's answer
// is sent back as a normal followup message
export interface QuestionMessage extends BaseMessage {
	type: "question";
	text: string;
	options: string[];
	multi_select: boolean;
	allow_free_text: boolean;
}

export interface AnswerMessage extends BaseMessage {
	type: "answer";
	answer_id: string;
	answer_title: string;
	answer_data_source_id: string;
	answer_query: string;
	iframe_url: string;
	// Set when the name is known
	answer_data_source_name?: string;
}

export type Message = TextMessage | QuestionMessage | AnswerMessage;

// In raw mode, upstream events are passed through unmodified instead of being reshaped into a
// `Message`, so their shape is not guaranteed to match `Message` at all.
export type RawMessage = Record<string, unknown>;

export interface StreamingMessagesState {
	messages: (Message | RawMessage)[];
	isDone: boolean;
}

// Spotter Model (Lumos) types live with their handlers in ./spotter-model/spotter-model-types.

/** The ids of an Analytics Agent answer's live session, which expires after about 8 hours */
export interface AnswerSessionIds {
	sessionIdentifier: string;
	generationNumber: number;
}

export interface Answer {
	title: string;
	session_identifier: string;
	generation_number: number;
}

/**
 * Identifier for a BACH pinboard session (returned by the BACH service when a pinboard is
 * loaded or mutated; required on subsequent calls that operate on the same session).
 */
export interface BachSession {
	transactionId: string;
	generationNumber: string;
}

// A liveboard to use as context in a Spotter chat, along with its loaded BACH session
export interface LiveboardContext {
	liveboardId: string;
	bachSession: BachSession;
}
