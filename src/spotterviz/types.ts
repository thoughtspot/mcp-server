/**
 * Types for the SpotterViz (Aurora liveboard agent) integration.
 *
 * `BachSession` lives in `src/thoughtspot/types.ts` because BACH is a general ThoughtSpot
 * concept; the types below are SpotterViz-specific.
 */

/**
 * Cluster feature flags Aurora reads from the `/init` body's `tenant_flags`. Aurora cannot look
 * these up itself, so they must mirror what the Liveboard UI sends or tools go missing.
 */
export interface SpotterVizTenantFlags {
	/** Sent as `enable_charting_skill`. */
	isChartSkillsEnabled: boolean;
	/** Sent as `is_insight_tile_enabled`; Aurora hides its insight tile tools without it. */
	isInsightTileEnabled: boolean;
}

/** Used when session info is unavailable: the values this server sent before it read flags. */
export const DEFAULT_SPOTTERVIZ_TENANT_FLAGS: SpotterVizTenantFlags = {
	isChartSkillsEnabled: true,
	isInsightTileEnabled: false,
};

export interface AuroraSessionInitResult {
	auroraSessionId: string;
	jwtToken: string;
	liveboardName?: string;
}

/**
 * Aurora session context stored in the shared ConversationStorageServer DO under the metadata
 * slot. Follow-up SpotterViz tools read this to address the right Aurora session. The instance
 * URL is not stored — it's taken fresh from ctx.props on each request.
 */
export interface AuroraSessionContext extends Record<string, unknown> {
	auroraSessionId: string;
	auroraJwtToken: string;
	transactionId: string;
	generationNumber: string;
	liveboardId?: string;
	liveboardName?: string;
}

export interface CreateSpotterVizSessionParams {
	/** The dashboard task this session belongs to; also the storage key for its state. */
	taskId: string;
	newLiveboardName?: string;
	existingLiveboardId?: string;
}

export interface CreateSpotterVizSessionResult {
	spotterVizSessionId: string;
	liveboardId: string;
	liveboardName?: string;
}

/**
 * Aurora SSE event format.
 */
export interface SpotterVizEvent extends Record<string, unknown> {
	event_type: string;
	data: Record<string, unknown>;
	message_id?: string | null;
	idx?: number | null;
	timestamp?: string | null;
	tool_id?: string | null;
	group_id?: string | null;
	heading?: string | null;
}

export interface SaveSpotterVizLiveboardParams {
	spotterVizSessionId: string;
	/** Generation to commit. Falls back to the stored one when the turn saw no refresh. */
	generationNumber?: string;
}

export interface SaveSpotterVizLiveboardResult {
	liveboardId: string;
	liveboardUrl: string;
}
