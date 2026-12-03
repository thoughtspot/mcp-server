import type { BachSession } from "../services/types";
/**
 * SpotterViz client.
 *
 * Aurora is reached through the same ThoughtSpot instance — nginx upstreams `/aurora/*` to the
 * Aurora MT host, rewrites the path (strips `/aurora`), and injects `X-Tenant-Host: $http_host`
 * itself — so we just call `<instanceUrl>/aurora/<path>` with the user's bearer token.
 */
import { TimeoutError, UPSTREAM_CALL_TIMEOUT_MS } from "./timeouts";
import {
	type AuroraSessionContext,
	type AuroraSessionInitResult,
	DEFAULT_SPOTTERVIZ_TENANT_FLAGS,
	type SpotterVizTenantFlags,
} from "./types";

export class SpotterVizClient {
	constructor(
		readonly instanceUrl: string,
		private readonly bearerToken: string,
		private readonly locale: string = "en-US",
		private readonly tenantFlags: SpotterVizTenantFlags = DEFAULT_SPOTTERVIZ_TENANT_FLAGS,
	) {}

	/**
	 * Build the headers for an Aurora request. The User-Agent override is mandatory — the AWS
	 * WAF in front of the Aurora path blocks the default `Cloudflare-Workers` UA that Workers'
	 * fetch injects. Pass `token` for endpoints that require the Aurora session JWT (everything
	 * except `/aurora/init`).
	 */
	private buildHeaders(
		acceptMimeType: string,
		token?: string,
	): Record<string, string> {
		const headers: Record<string, string> = {
			"Content-Type": "application/json",
			"user-agent": "ThoughtSpot-ts-client",
			Accept: acceptMimeType,
			Authorization: `Bearer ${this.bearerToken}`,
		};
		if (token) {
			headers["X-Aurora-Session-Token"] = token;
		}
		return headers;
	}

	/**
	 * Open an Aurora session bound to an active BACH pinboard generation. Returns the Aurora
	 * session id and a short-lived JWT that subsequent `submitAuroraQuery` calls must echo back
	 * via the `X-Aurora-Session-Token` header.
	 */
	async createAuroraSession(
		bachSession: BachSession,
	): Promise<AuroraSessionInitResult> {
		let response: Response;
		try {
			response = await fetch(`${this.instanceUrl}/aurora/init`, {
				method: "POST",
				signal: AbortSignal.timeout(UPSTREAM_CALL_TIMEOUT_MS),
				headers: this.buildHeaders("application/json"),
				body: JSON.stringify({
					session_id: {
						transaction_id: bachSession.transactionId,
						generation_number: bachSession.generationNumber,
					},
					locale: this.locale,
					starter_prompts: [],
					tenant_flags: {
						enable_charting_skill: this.tenantFlags.isChartSkillsEnabled,
						is_insight_tile_enabled: this.tenantFlags.isInsightTileEnabled,
					},
				}),
			});
		} catch (error) {
			if ((error as Error).name === "TimeoutError") {
				throw new TimeoutError("Starting SpotterViz", UPSTREAM_CALL_TIMEOUT_MS);
			}
			throw error;
		}

		if (!response.ok) {
			const errorText = await response.text();
			throw new Error(
				`createAuroraSession failed (${response.status}): ${errorText}`,
			);
		}

		const data = (await response.json()) as {
			success?: boolean;
			message?: string;
			errors?: string[];
			jwt_token?: string;
			session_id?: string;
			liveboard_name?: string;
		} | null;

		// A non-object body would otherwise surface as an opaque TypeError on the next line.
		if (!data || typeof data !== "object") {
			throw new Error(
				`createAuroraSession failed: Aurora /init returned a non-object response: ${JSON.stringify(data)}`,
			);
		}

		if (!data.success || !data.session_id || !data.jwt_token) {
			const errMsg =
				data.errors?.join("; ") ||
				data.message ||
				"Aurora /init returned an unsuccessful response";
			throw new Error(`createAuroraSession failed: ${errMsg}`);
		}

		return {
			auroraSessionId: data.session_id,
			jwtToken: data.jwt_token,
			liveboardName: data.liveboard_name,
		};
	}

	/**
	 * Submit a user message to an existing Aurora session and obtain an SSE stream of agent events.
	 * The returned Response carries an SSE body; the caller must drain it via `body.getReader()`.
	 * `signal` aborts both the wait for headers and the body, so the caller owns all time limits.
	 */
	async submitAuroraQuery(
		auroraCtx: AuroraSessionContext,
		message: string,
		signal?: AbortSignal,
	): Promise<Response> {
		const response = await fetch(`${this.instanceUrl}/aurora/chat/stream`, {
			method: "POST",
			signal,
			headers: this.buildHeaders("text/event-stream", auroraCtx.auroraJwtToken),
			body: JSON.stringify({
				message,
				session_id: {
					transaction_id: auroraCtx.transactionId,
					generation_number: auroraCtx.generationNumber,
				},
				liveboard_id: auroraCtx.liveboardId,
				stream: true,
				locale: this.locale,
			}),
		});

		if (!response.ok) {
			const errorText = await response.text();
			throw new Error(
				`submitAuroraQuery failed (${response.status}): ${errorText}`,
			);
		}

		return response;
	}
}
