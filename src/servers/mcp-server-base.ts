import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
	CallToolRequestSchema,
	ListResourcesRequestSchema,
	ListToolsRequestSchema,
	type ListToolsResult,
	ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { type Span, SpanStatusCode } from "@opentelemetry/api";
import type { z } from "zod";
import { installAgentInsights } from "../agent-insights";
import { TrackEvent, type Tracker, Trackers } from "../metrics";
import { MixpanelTracker } from "../metrics/mixpanel/mixpanel";
import type { ApiVersionMode } from "../metrics/runtime/metric-types";
import {
	type MetricsRecorder,
	scheduleMetricsFlush,
} from "../metrics/runtime/metrics-recorder";
import type {
	MetricAnalyticsContext,
	MetricEventIdentity,
} from "../metrics/runtime/metrics-sink";
import { createRequestMetricsRecorder } from "../metrics/runtime/request-metrics";
import {
	type ToolMetricApiSurface,
	getToolMetricOutcomeFromError,
	getToolMetricOutcomeFromResult,
	recordToolInvocationMetrics,
} from "../metrics/runtime/tool-metrics";
import { getActiveSpan, withSpan } from "../metrics/tracing/tracing-utils";
import { ThoughtSpotClient } from "../services/clients/thoughtspot-client";
import { ThoughtSpotOrgsService } from "../services/thoughtspot-orgs-service";
import { ThoughtSpotService } from "../services/thoughtspot-service";
import type { SessionInfo } from "../services/types";
import { SpotterVizClient } from "../spotterviz/spotterviz-client";
import { SpotterVizService } from "../spotterviz/spotterviz-service";
import {
	DEFAULT_SPOTTERVIZ_TENANT_FLAGS,
	type SpotterVizTenantFlags,
} from "../spotterviz/types";
import { OrgStorageServiceClient } from "../storage-service/org-storage-service";
import { StorageServiceClient } from "../storage-service/storage-service";
import type { Props } from "../utils";
import { ToolName } from "./tool-definitions";

// Client-chosen names stay out of metric labels to keep their cardinality bounded.
const KNOWN_TOOL_NAMES: ReadonlySet<string> = new Set(Object.values(ToolName));
const UNKNOWN_TOOL_LABEL = "unknown";

// Response utility types
export type ContentItem = {
	type: "text";
	text: string;
};

export type SuccessResponse<T = any> = {
	content: ContentItem[];
	structuredContent?: T;
};

export type ErrorResponse = {
	isError: true;
	content: ContentItem[];
};

export type ToolResponse = SuccessResponse | ErrorResponse;

// Privileges that grant data download. `DATADOWNLOADING` is the classic
// privilege; `CAN_DOWNLOAD_DETAILED_DATA` is its RBAC equivalent; admins
// implicitly have it. Any one is sufficient.
const DATA_DOWNLOAD_PRIVILEGES = [
	"DATADOWNLOADING",
	"CAN_DOWNLOAD_DETAILED_DATA",
	"ADMINISTRATION",
];

/**
 * Privileges that let a user create or edit data models (Worksheets/Models). `DATAMANAGEMENT` is
 * the classic "Can manage data" privilege and `CAN_MANAGE_WORKSHEET_VIEWS_TABLES` its granular RBAC
 * equivalent ("Can manage data models"); `ADMINISTRATION` covers everything.
 */
const DATA_MODELING_PRIVILEGES = [
	"DATAMANAGEMENT",
	"CAN_MANAGE_WORKSHEET_VIEWS_TABLES",
	"ADMINISTRATION",
];

/** Privileges that let a user create or edit Liveboards when RBAC v2 is on. */
const LIVEBOARD_CREATE_PRIVILEGES = ["CAN_CREATE_LIVEBOARD", "ADMINISTRATION"];

export interface Context {
	props: Props;
	env: Env;
	ctx?: DurableObjectState;
}

export abstract class BaseMCPServer extends Server {
	protected trackers: Trackers = new Trackers();
	protected sessionInfo: SessionInfo | undefined;
	// In-flight ensureSessionInfo() refetch, so concurrent callers share one fetch.
	private sessionInfoPromise?: Promise<void>;

	constructor(
		protected ctx: Context,
		serverName?: string,
		serverVersion?: string,
	) {
		super(
			{
				name: serverName || "ThoughtSpot",
				version: serverVersion || "1.0.0",
			},
			{
				capabilities: {
					tools: {},
					completion: {},
					// listChanged: the resource set (datasources) changes on switch_org,
					// so we notify clients to re-list.
					resources: { listChanged: true },
				},
			},
		);
	}

	/**
	 * Whether Spotter data source discovery (Auto Mode) is enabled
	 */
	protected isSpotterDataSourceDiscoveryEnabled(): boolean {
		if (!this.sessionInfo) {
			console.warn(
				"Session info not available when checking data source discovery flag",
			);
			return true;
		}
		return (
			this.sessionInfo.configInfo?.enableSpotterDataSourceDiscovery === true
		);
	}

	/**
	 * Whether Orgs feature is enabled
	 */
	protected isOrgsEnabled(): boolean {
		if (!this.sessionInfo) {
			console.warn("Session info not available when checking orgs flag");
			return true;
		}
		return this.sessionInfo.configInfo?.orgsConfiguration?.enabled === true;
	}

	/**
	 * Whether Spotter chat history (save chat) is enabled
	 */
	protected isSpotterChatHistoryEnabled(): boolean {
		if (!this.sessionInfo) {
			console.warn(
				"Session info not available when checking chat history flag",
			);
			return true;
		}
		return this.sessionInfo.configInfo?.showSpotterPastConversations === true;
	}

	/**
	 * Whether SpotterX is enabled
	 */
	protected isSpotterXEnabled(): boolean {
		if (!this.sessionInfo) {
			console.warn("Session info not available when checking SpotterX flag");
			return false;
		}
		return this.sessionInfo.configInfo?.isSpotterXEnabled === true;
	}

	/**
	 * The cluster flags SpotterViz forwards to Aurora's `/init`, read the way the Liveboard UI
	 * reads them. Aurora only exposes some tools (e.g. insight tiles) when these say so.
	 */
	protected getSpotterVizTenantFlags(): SpotterVizTenantFlags {
		if (!this.sessionInfo) {
			console.warn(
				"Session info not available when reading SpotterViz tenant flags",
			);
			return DEFAULT_SPOTTERVIZ_TENANT_FLAGS;
		}
		const { isChartSkillsEnabled, isInsightTileEnabled } =
			this.sessionInfo.configInfo ?? {};
		return {
			// "inherit" follows SpotterViz, which is on if we got here.
			isChartSkillsEnabled:
				isChartSkillsEnabled === "true" || isChartSkillsEnabled === "inherit",
			isInsightTileEnabled: isInsightTileEnabled === true,
		};
	}

	/**
	 * Whether SpotterViz is on for the current org, read from the same setting the Liveboard UI uses
	 * (`enableKaiosAgent`). Fails closed like the UI: without session info we treat it as off, so an
	 * org that turned SpotterViz off is never routed to it.
	 */
	protected isSpotterVizEnabled(): boolean {
		if (!this.sessionInfo) {
			console.warn("Session info not available when checking SpotterViz flag");
			return false;
		}
		return this.sessionInfo.configInfo?.enableKaiosAgent === true;
	}

	/**
	 * Whether the user can create or edit Liveboards, mirroring the Liveboard UI's
	 * `canCreateLiveboard()`. Only gated when the org has RBAC v2 Liveboard privileges on; then the
	 * user needs CAN_CREATE_LIVEBOARD or ADMINISTRATION. Open by default otherwise, and while the
	 * privilege list is not loaded, so only an explicit revocation hides the tools. Callosum enforces
	 * the same privilege on save, so this gate only spares the user a build that cannot be saved.
	 */
	protected canCreateLiveboards(): boolean {
		if (
			this.sessionInfo?.configInfo?.liveboardRBACPrivilegesV2Enabled !== true
		) {
			return true;
		}
		const privileges = this.sessionInfo.privileges;
		if (!Array.isArray(privileges)) {
			return true;
		}
		return privileges.some((privilege) =>
			LIVEBOARD_CREATE_PRIVILEGES.includes(String(privilege)),
		);
	}

	/**
	 * Whether the user can create or edit data models, which gates the Spotter Model tools.
	 *
	 * Unlike the feature-flag helpers above, this fails CLOSED: without session info we cannot prove
	 * the privilege, and offering a tool the user will only get a permission error from is worse than
	 * hiding one they could have used. Call ensureSessionInfo() first if repair is worth attempting.
	 */
	protected canManageDataModels(): boolean {
		const privileges = this.sessionInfo?.privileges;
		if (!Array.isArray(privileges)) {
			console.warn(
				"Session info not available when checking data modeling privileges",
			);
			return false;
		}
		return privileges.some((privilege) =>
			DATA_MODELING_PRIVILEGES.includes(String(privilege)),
		);
	}

	/**
	 * Whether the user can download data (gates the get_data tool)
	 */
	protected canDownloadData(): boolean {
		// Permission gate: fail CLOSED. If session info (hence privileges) is
		// unavailable — e.g. an unauthorized token where getSessionInfo failed —
		// we cannot confirm the privilege, so hide get_data rather than expose it.
		if (!this.sessionInfo) {
			return false;
		}
		const privileges = this.sessionInfo.privileges;
		if (!Array.isArray(privileges)) {
			return false;
		}
		return privileges.some((p) => DATA_DOWNLOAD_PRIVILEGES.includes(p));
	}

	/**
	 * Initialize span with common attributes (user_guid and instance_url)
	 */
	protected initSpanWithCommonAttributes(): Span | undefined {
		const span = getActiveSpan();
		span?.setAttributes({
			user_guid: this.sessionInfo?.userGUID || "unknown",
			instance_url: this.ctx.props?.instanceUrl || "unknown",
		});
		return span;
	}

	/**
	 * Create a standardized error response
	 */
	protected createErrorResponse(
		message: string,
		statusMessage?: string,
	): ErrorResponse {
		const span = this.initSpanWithCommonAttributes();
		span?.setStatus({
			code: SpanStatusCode.ERROR,
			message: statusMessage || message,
		});
		return {
			isError: true,
			content: [{ type: "text", text: `ERROR: ${message}` }],
		};
	}

	/**
	 * Create a standardized success response with a single message
	 */
	protected createSuccessResponse(
		message: string,
		statusMessage?: string,
	): SuccessResponse {
		const span = this.initSpanWithCommonAttributes();
		span?.setStatus({
			code: SpanStatusCode.OK,
			message: statusMessage || message,
		});
		return {
			content: [{ type: "text", text: message }],
		};
	}

	/**
	 * Create a standardized success response with multiple content items
	 */
	protected createMultiContentSuccessResponse(
		content: ContentItem[],
		statusMessage: string,
	): SuccessResponse {
		const span = this.initSpanWithCommonAttributes();
		span?.setStatus({ code: SpanStatusCode.OK, message: statusMessage });
		return {
			content,
		};
	}

	/**
	 * Create a standardized success response with an array of text items
	 */
	protected createArraySuccessResponse(
		texts: string[],
		statusMessage: string,
	): SuccessResponse {
		const span = this.initSpanWithCommonAttributes();
		span?.setStatus({ code: SpanStatusCode.OK, message: statusMessage });
		return {
			content: texts.map((text) => ({ type: "text", text })),
		};
	}

	protected createStructuredContentSuccessResponse<T>(
		structuredContent: T,
		statusMessage: string,
	): SuccessResponse<T> {
		const span = this.initSpanWithCommonAttributes();
		span?.setStatus({ code: SpanStatusCode.OK, message: statusMessage });
		return {
			content: [
				{
					type: "text",
					text: JSON.stringify(structuredContent),
				},
			],
			structuredContent,
		};
	}

	/**
	 * Stable per-login hash used to namespace this user's durable storage (both
	 * conversation buffers and active-org state), keeping users isolated.
	 *
	 * Keyed on the refresh token when present (OAuth): it is stable across the
	 * access token's 24h rotation and only changes on full reauthentication, so
	 * storage survives token refresh and resets on reauth. Falls back to the
	 * access token for static bearer/token connections, which have no refresh
	 * token (their token is long-lived).
	 */
	protected async getStorageKeyHash(): Promise<string> {
		const keyToken =
			this.ctx.props.globalRefreshToken ?? this.ctx.props.accessToken;
		if (!keyToken || keyToken.length === 0) {
			throw new Error("A token is required to derive the storage key");
		}
		const hashBuffer = await crypto.subtle.digest(
			"SHA-256",
			new TextEncoder().encode(keyToken),
		);
		return Buffer.from(new Uint8Array(hashBuffer)).toString("base64url");
	}

	protected async getStorageService(): Promise<StorageServiceClient> {
		const hashUrlSafe = await this.getStorageKeyHash();
		return new StorageServiceClient(
			this.ctx.env
				.CONVERSATION_STORAGE_OBJECT as unknown as DurableObjectNamespace,
			hashUrlSafe,
		);
	}

	protected async getOrgStorageService(): Promise<OrgStorageServiceClient> {
		const hashUrlSafe = await this.getStorageKeyHash();
		return new OrgStorageServiceClient(
			this.ctx.env.USER_TOKEN_OBJECT as unknown as DurableObjectNamespace,
			hashUrlSafe,
		);
	}

	protected abstract getActiveOrgId(): string | undefined;
	// The token to authenticate the current request: the org-scoped token when an
	// org is active, otherwise the global/cluster token.
	protected abstract getActiveToken(): string;

	// Build a ThoughtSpotOrgsService bound to an explicit (cluster-wide) token for org listing
	// / org-token minting.
	protected getOrgService(
		bearerToken: string,
		orgId?: string,
		recorder?: MetricsRecorder,
	) {
		return new ThoughtSpotOrgsService(
			new ThoughtSpotClient({
				instanceUrl: this.ctx.props.instanceUrl,
				token: bearerToken,
				tenantId: this.sessionInfo?.configInfo?.selfClusterId ?? "",
				orgId: orgId ?? "",
				userId: this.sessionInfo?.userGUID ?? "",
			}),
			recorder,
		);
	}

	protected getThoughtSpotService(
		recorder?: MetricsRecorder,
		analyticsContextOverride?: MetricAnalyticsContext,
	) {
		return new ThoughtSpotService(
			new ThoughtSpotClient({
				instanceUrl: this.ctx.props.instanceUrl,
				token: this.getActiveToken(),
				tenantId: this.sessionInfo?.configInfo?.selfClusterId ?? "",
				orgId: this.getActiveOrgId() ?? "",
				userId: this.sessionInfo?.userGUID ?? "",
				userAgent: this.ctx.props.userAgent,
			}),
			{
				recorder,
				metricsEnv: this.ctx.env as unknown as Record<string, unknown>,
				waitUntil: this.getMetricsWaitUntil(),
				analyticsContext: this.mergeMetricAnalyticsContext(
					analyticsContextOverride,
				),
				eventIdentity: this.getMetricEventIdentity(),
			},
		);
	}

	protected async getSpotterVizService(
		recorder?: MetricsRecorder,
	): Promise<SpotterVizService> {
		return new SpotterVizService(
			this.getThoughtSpotService(recorder),
			await this.getStorageService(),
			// Aurora must get the same token as every other upstream call: the grant's
			// accessToken is frozen at login and 401s once it expires (~24h), even
			// while the kept-warm token is still valid.
			new SpotterVizClient(
				this.ctx.props.instanceUrl,
				this.getActiveToken(),
				this.getSpotterVizTenantFlags(),
			),
			recorder,
		);
	}

	protected abstract getToolMetricApiSurface(): ToolMetricApiSurface;

	protected getToolMetricApiVersionLabel(): string | undefined {
		return undefined;
	}

	protected getToolMetricApiVersionModeLabel(): ApiVersionMode | undefined {
		return undefined;
	}

	protected getToolMetricApiReleaseDateLabel(): string | undefined {
		return undefined;
	}

	protected getMetricAnalyticsContext(): MetricAnalyticsContext | undefined {
		const apiRequestedVersion = this.ctx.props.apiRequestedVersion;
		if (
			typeof apiRequestedVersion !== "string" ||
			apiRequestedVersion.length === 0
		) {
			return undefined;
		}

		return {
			apiRequestedVersion,
		};
	}

	protected mergeMetricAnalyticsContext(
		override?: MetricAnalyticsContext,
	): MetricAnalyticsContext | undefined {
		const baseContext = this.getMetricAnalyticsContext();
		if (!baseContext && !override) {
			return undefined;
		}

		return {
			...baseContext,
			...override,
		};
	}

	protected getMetricEventIdentity(): MetricEventIdentity | undefined {
		if (!this.sessionInfo) {
			return undefined;
		}

		const clusterId = this.sessionInfo.configInfo?.selfClusterId;
		const tenantId = clusterId ? String(clusterId) : undefined;
		const userId = this.sessionInfo.userGUID
			? String(this.sessionInfo.userGUID)
			: undefined;
		if (!tenantId && !userId) {
			return undefined;
		}

		return {
			tenantId,
			userId,
		};
	}

	protected getMetricsWaitUntil() {
		return this.ctx.ctx?.waitUntil?.bind(this.ctx.ctx);
	}

	private createToolMetricsRecorder(): MetricsRecorder {
		const recorder = createRequestMetricsRecorder(
			this.ctx.env as unknown as Record<string, unknown>,
		);
		recorder.setAnalyticsContext(this.getMetricAnalyticsContext());
		recorder.setEventIdentity(this.getMetricEventIdentity());
		return recorder;
	}

	private recordToolMetricsSafe(
		recorder: MetricsRecorder,
		toolName: string,
		outcome: ReturnType<typeof getToolMetricOutcomeFromError>,
		durationMs: number,
	): void {
		try {
			recordToolInvocationMetrics(
				recorder,
				toolName,
				this.getToolMetricApiSurface(),
				outcome,
				durationMs,
				this.getToolMetricApiVersionLabel(),
				this.getToolMetricApiVersionModeLabel(),
				this.getToolMetricApiReleaseDateLabel(),
			);
		} catch (error) {
			console.error(
				`[metrics] Failed to record tool metrics for ${toolName}`,
				error,
			);
		}
	}

	private async withToolMetrics<T>(
		request: z.infer<typeof CallToolRequestSchema>,
		handler: (recorder: MetricsRecorder) => Promise<T>,
	): Promise<T> {
		const recorder = this.createToolMetricsRecorder();
		const startedAt = Date.now();
		let outcome: ReturnType<typeof getToolMetricOutcomeFromError> | undefined;

		try {
			const result = await handler(recorder);
			outcome = getToolMetricOutcomeFromResult(result);
			return result;
		} catch (error) {
			outcome = getToolMetricOutcomeFromError(error);
			throw error;
		} finally {
			if (outcome) {
				this.recordToolMetricsSafe(
					recorder,
					KNOWN_TOOL_NAMES.has(request.params.name)
						? request.params.name
						: UNKNOWN_TOOL_LABEL,
					outcome,
					Date.now() - startedAt,
				);
			}
			scheduleMetricsFlush(recorder, this.getMetricsWaitUntil());
		}
	}

	protected async initializeService(): Promise<void> {
		try {
			this.sessionInfo = await this.getThoughtSpotService().getSessionInfo();
			const mixpanel = new MixpanelTracker(
				this.sessionInfo,
				this.ctx.props.clientName,
			);
			this.addTracker(mixpanel);
		} catch (error) {
			console.error("Error initializing session info:", error);
		}
	}

	/**
	 * Fallback: refetch session info if it's still null (preInit normally loads the
	 * token so the init-time fetch succeeds, but if that failed too — e.g. a
	 * transient error — repair on demand here). Called by callers that read
	 * session-info-gated state. No-op once populated; best-effort, so a failure
	 * keeps the gates fail-closed.
	 */
	protected async ensureSessionInfo(): Promise<void> {
		if (this.sessionInfo) {
			return;
		}
		if (!this.sessionInfoPromise) {
			this.sessionInfoPromise = this.initializeService().finally(() => {
				this.sessionInfoPromise = undefined;
			});
		}
		await this.sessionInfoPromise;
	}

	// Refetch session info in place (e.g. after an org switch) so privilege-gated
	// state re-derives under the current token, without re-running full init. On
	// failure keep the existing value.
	protected async refreshSessionInfo(): Promise<void> {
		try {
			this.sessionInfo = await this.getThoughtSpotService().getSessionInfo();
		} catch (error) {
			console.error("Error refreshing session info:", error);
		}
	}

	/**
	 * Abstract method to be implemented by subclasses for listing tools
	 */
	protected abstract listTools(): Promise<ListToolsResult>;

	/**
	 * Abstract method to be implemented by subclasses for listing resources
	 */
	protected abstract listResources(): Promise<{ resources: any[] }>;

	/**
	 * Abstract method to be implemented by subclasses for reading resources
	 */
	protected abstract readResource(
		request: z.infer<typeof ReadResourceRequestSchema>,
	): Promise<{ contents: any[] }>;

	/**
	 * Abstract method to be implemented by subclasses for calling tools
	 */
	protected abstract callTool(
		request: z.infer<typeof CallToolRequestSchema>,
		recorder: MetricsRecorder,
	): Promise<any>;

	async init() {
		// Runs before initializeService() so a subclass can load the token that
		// getSessionInfo authenticates with (else the init fetch uses the frozen
		// props token and fails after it expires). Best-effort.
		try {
			await this.preInit();
		} catch (error) {
			console.error("preInit failed:", error);
		}

		// Initialize the service-specific functionality
		await this.initializeService();

		// Track initialization
		this.trackers.track(TrackEvent.Init);

		// Set up request handlers
		this.setRequestHandler(ListToolsRequestSchema, async () => {
			return withSpan("list-tools", async () => {
				this.initSpanWithCommonAttributes();
				return this.listTools();
			});
		});

		this.setRequestHandler(ListResourcesRequestSchema, async () => {
			return withSpan("list-resources", async () => {
				this.initSpanWithCommonAttributes();
				return this.listResources();
			});
		});

		this.setRequestHandler(
			ReadResourceRequestSchema,
			async (request: z.infer<typeof ReadResourceRequestSchema>) => {
				return withSpan("read-resource", async () => {
					this.initSpanWithCommonAttributes();
					return this.readResource(request);
				});
			},
		);

		// Handle call tool request
		this.setRequestHandler(
			CallToolRequestSchema,
			async (request: z.infer<typeof CallToolRequestSchema>) => {
				return withSpan("call-tool", async () => {
					this.initSpanWithCommonAttributes();
					return this.withToolMetrics(request, (recorder) =>
						this.callTool(request, recorder),
					);
				});
			},
		);

		// Subclass post-initialization hook (runs after sessionInfo is available
		// and handlers are registered). Best-effort: failures must not break the
		// connection.
		try {
			await this.postInit();
		} catch (error) {
			console.error("postInit failed:", error);
		}

		await installAgentInsights(this, {
			env: this.ctx.env,
			instanceUrl: this.ctx.props.instanceUrl,
			apiVersion: this.ctx.props.apiVersion,
			getSessionInfo: () => this.sessionInfo,
		});
	}

	/**
	 * Optional hook for subclasses to run setup BEFORE initializeService()
	 * (i.e. before getSessionInfo). Default no-op.
	 */
	protected async preInit(): Promise<void> {}

	/**
	 * Optional hook for subclasses to run setup after init(). Default no-op.
	 */
	protected async postInit(): Promise<void> {}

	async addTracker(tracker: Tracker) {
		this.trackers.add(tracker);
	}
}
