import {
	ORG_TOKEN_VALIDITY_SEC,
	fetchOrgToken,
	refreshGlobalToken,
} from "../services/clients/thoughtspot-token-client";
import { ThoughtSpotApiError } from "../services/types";

const ACTIVE_ORG_KEY = "active-org-id";
const ORG_TOKEN_KEY = "active-org-token";
// Epoch ms when the stored org token expires. Absent for tokens stored before
// this key existed; those are treated as due for a re-mint.
const ORG_TOKEN_EXPIRES_AT_KEY = "active-org-token-expires-at";
const GLOBAL_TOKEN_KEY = "global-token-details";
const SESSION_IDLE_TTL_MS = 14 * 24 * 60 * 60 * 1000;

// The refresh alarm fires a lead time before the cluster token's real expiry:
// a third of its remaining life, kept between 3 min and 2 h. A 15-minute token
// is refreshed with 5 min left, a 10-minute one with ~3.3 min left and a
// 24-hour one with 2 h left.
const REFRESH_LEAD_FRACTION = 1 / 3;
export const MIN_REFRESH_LEAD_MS = 3 * 60 * 1000;
export const MAX_REFRESH_LEAD_MS = 2 * 60 * 60 * 1000;
// Floor on every alarm delay, so a bad expiry can never spin the alarm.
export const MIN_ALARM_DELAY_MS = 10 * 1000;
// Expiry unknown: refresh soon, which learns the real expiry from the response.
export const UNKNOWN_EXPIRY_REFRESH_DELAY_MS = 5 * 60 * 1000;
// A failed refresh is retried with backoff (30 s doubling, capped at 15 min),
// only while the current token is still valid.
export const RETRY_BASE_DELAY_MS = 30 * 1000;
export const RETRY_MAX_DELAY_MS = 15 * 60 * 1000;
// A tool call refreshes the token itself when less than this is left. Below the
// alarm's minimum lead, so normally the alarm has already refreshed it.
export const ON_USE_REFRESH_MIN_VALIDITY_MS = 2 * 60 * 1000;
const ORG_TOKEN_VALIDITY_MS = ORG_TOKEN_VALIDITY_SEC * 1000;
// The org token is re-minted unless it outlives the new global token by this. It
// then never runs out between refreshes, and short global tokens (refreshed every
// ~7 min) don't re-mint it each time.
const ORG_TOKEN_MIN_MARGIN_MS = ORG_TOKEN_VALIDITY_MS / 2;

export type GlobalTokenData = {
	globalToken: string;
	globalRefreshToken: string;
	instanceUrl: string;
	globalTokenExpiresAt?: number;
	lastSeenAt?: number;
	// Drives the retry backoff; reset on a successful refresh.
	consecutiveRefreshFailures?: number;
	// The cluster refused to refresh this token (401/403), so don't ask again.
	refreshRejected?: boolean;
	// For diagnosing early reauth.
	lastRefreshOkAt?: number;
};

// refreshed: new token stored. failed: transient error, retry scheduled.
// rejected: the cluster refused the refresh (401/403), keep-warm stopped.
// expired: the token had already expired, so it can no longer be refreshed.
// absent: no token stored.
type RefreshOutcome =
	| "refreshed"
	| "failed"
	| "rejected"
	| "expired"
	| "absent";

export type EnsureFreshResult = {
	globalToken: string | null;
	globalTokenExpiresAt: number | null;
	outcome: "fresh" | RefreshOutcome;
};

type RefreshReason = "alarm" | "on-use";

// When to refresh a token that expires at expiresAt (epoch ms).
export function nextRefreshAt(
	expiresAt: number | undefined,
	now: number,
): number {
	if (typeof expiresAt !== "number") {
		return now + UNKNOWN_EXPIRY_REFRESH_DELAY_MS;
	}
	const lead = Math.min(
		MAX_REFRESH_LEAD_MS,
		Math.max(
			MIN_REFRESH_LEAD_MS,
			Math.round((expiresAt - now) * REFRESH_LEAD_FRACTION),
		),
	);
	return Math.max(now + MIN_ALARM_DELAY_MS, expiresAt - lead);
}

// When to retry after the given number of consecutive failures. Never later
// than just before expiry; if that has passed, the alarm finds the token
// expired and stops.
export function retryRefreshAt(
	failures: number,
	expiresAt: number | undefined,
	now: number,
): number {
	const backoff = Math.min(
		RETRY_MAX_DELAY_MS,
		RETRY_BASE_DELAY_MS * 2 ** (failures - 1),
	);
	const latest = (expiresAt ?? Number.POSITIVE_INFINITY) - MIN_ALARM_DELAY_MS;
	return Math.max(now + MIN_ALARM_DELAY_MS, Math.min(now + backoff, latest));
}

const isAccessDenied = (error: unknown): boolean =>
	error instanceof ThoughtSpotApiError &&
	(error.status === 401 || error.status === 403);

// Log a token prefix only, never the full value.
const tokPrefix = (t: string | null | undefined): string =>
	t ? `${t.slice(0, 6)}…(${t.length})` : "<none>";

// Minutes under 2 h (tokens can now live 10 min), hours above.
const asDuration = (ms: number): string =>
	Math.abs(ms) < 2 * 3_600_000
		? `${(ms / 60_000).toFixed(1)}m`
		: `${(ms / 3_600_000).toFixed(1)}h`;

// One-line token-health snapshot for [keepwarm-debug] logs.
function tokenHealth(store: GlobalTokenData): string {
	const now = Date.now();
	const expiresAt = store.globalTokenExpiresAt;
	const ttl =
		typeof expiresAt === "number"
			? `expiresIn=${asDuration(expiresAt - now)}${expiresAt <= now ? " (EXPIRED)" : ""}`
			: "expiresIn=unknown";
	const idle =
		store.lastSeenAt != null
			? `idle=${asDuration(now - store.lastSeenAt)}`
			: "idle=unknown";
	const lastOk =
		store.lastRefreshOkAt != null
			? `sinceLastRefreshOk=${asDuration(now - store.lastRefreshOkAt)}`
			: "sinceLastRefreshOk=never";
	return `token=${tokPrefix(store.globalToken)} ${ttl} ${idle} ${lastOk} consecFailures=${store.consecutiveRefreshFailures ?? 0}`;
}

// Per-user token/org DO, shared across the user's fanned-out sessions via the
// storage-key hash. Owns the active org + org token and the keep-warm cluster
// token: refreshed a lead time before its real expiry (and on use when close to
// it), abandoned after 14 idle days.
export class UserTokenStoreSQLite {
	// One refresh at a time: the alarm and on-use refreshes share it, so
	// concurrent tool calls cause a single gettoken call and a rotated refresh
	// token is never raced.
	private refreshInFlight: Promise<RefreshOutcome> | null = null;

	constructor(
		private state: DurableObjectState,
		private env: Env,
	) {}

	// Stable per-user key for [keepwarm-debug] logs (DO id prefix — hash-derived,
	// not a token). Lets you grep one user's full alarm/refresh/expiry history.
	private userKey(): string {
		return `user=${this.state.id?.toString().slice(0, 12) ?? "unknown"}`;
	}

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		const parts = url.pathname.split("/");
		const operation = parts[3] ?? "";

		try {
			switch (`${request.method} /${operation}`) {
				case "GET /active-org-id-and-token": {
					const [activeOrgId, orgToken] = await Promise.all([
						this.state.storage.get<string>(ACTIVE_ORG_KEY),
						this.state.storage.get<string>(ORG_TOKEN_KEY),
					]);
					return Response.json({
						activeOrgId: activeOrgId ?? null,
						activeOrgToken: orgToken ?? null,
					});
				}

				// Clear the token only on a real org change; re-setting the same org
				// (every cold connect) must not delete a token a sibling just minted.
				case "POST /active-org-id-and-token": {
					const body = (await request.json()) as {
						activeOrgId: string;
						activeOrgToken?: string | null;
					};
					if (body.activeOrgToken) {
						await this.state.storage.put({
							[ACTIVE_ORG_KEY]: body.activeOrgId,
							[ORG_TOKEN_KEY]: body.activeOrgToken,
							[ORG_TOKEN_EXPIRES_AT_KEY]: Date.now() + ORG_TOKEN_VALIDITY_MS,
						});
						return Response.json({ ok: true });
					}
					const previousOrgId =
						await this.state.storage.get<string>(ACTIVE_ORG_KEY);
					if (previousOrgId !== body.activeOrgId) {
						await this.state.storage.put<string>(
							ACTIVE_ORG_KEY,
							body.activeOrgId,
						);
						await this.state.storage.delete([
							ORG_TOKEN_KEY,
							ORG_TOKEN_EXPIRES_AT_KEY,
						]);
					}
					return Response.json({ ok: true });
				}

				case "GET /global-token-data": {
					const store =
						(await this.state.storage.get<GlobalTokenData>(GLOBAL_TOKEN_KEY)) ??
						null;
					return Response.json({
						globalToken: store?.globalToken ?? null,
						globalTokenExpiresAt: store?.globalTokenExpiresAt ?? null,
					});
				}

				case "POST /global-token-data": {
					const body = (await request.json()) as GlobalTokenData;
					await this.storeGlobalTokenData(body);
					return Response.json({ ok: true });
				}

				// Returns the global token, refreshing it first when it is about to
				// expire.
				case "POST /ensure-fresh":
					return Response.json(await this.ensureFresh());

				// Sent on every tool call, without the call waiting for it. Also
				// refreshes a token about to expire, so a session that only uses its
				// org token still covers for a late or failed alarm.
				case "POST /last-seen": {
					await this.touchLastSeen();
					await this.ensureFresh();
					return Response.json({ ok: true });
				}

				default:
					return new Response("Not Found", { status: 404 });
			}
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			console.error("Error handling user token-store request:", message);
			return Response.json({ error: message }, { status: 500 });
		}
	}

	private async storeGlobalTokenData(store: GlobalTokenData): Promise<void> {
		const existing =
			await this.state.storage.get<GlobalTokenData>(GLOBAL_TOKEN_KEY);
		// Same token already stored (every cold connect re-seeds): the refresh
		// alarm was armed when it was first stored, so nothing to do.
		if (existing?.globalToken === store.globalToken) {
			return;
		}
		await this.state.storage.put<GlobalTokenData>(GLOBAL_TOKEN_KEY, {
			...store,
			lastSeenAt: existing?.lastSeenAt ?? Date.now(),
		});
		const now = Date.now();
		const refreshAt = nextRefreshAt(store.globalTokenExpiresAt, now);
		console.log(
			`[keepwarm-debug] ${this.userKey()} seeded token ${tokPrefix(store.globalToken)}, arming alarm +${asDuration(refreshAt - now)}; ${tokenHealth(store)}`,
		);
		await this.state.storage.setAlarm(refreshAt);
	}

	private async touchLastSeen(): Promise<void> {
		const store =
			await this.state.storage.get<GlobalTokenData>(GLOBAL_TOKEN_KEY);
		if (!store) {
			return;
		}
		const now = Date.now();
		const THROTTLE_MS = 60 * 60 * 1000; // 1 hour
		if (store.lastSeenAt && now - store.lastSeenAt < THROTTLE_MS) {
			return;
		}
		await this.state.storage.put<GlobalTokenData>(GLOBAL_TOKEN_KEY, {
			...store,
			lastSeenAt: now,
		});
	}

	private async ensureFresh(): Promise<EnsureFreshResult> {
		const store =
			await this.state.storage.get<GlobalTokenData>(GLOBAL_TOKEN_KEY);
		const result = (
			from: GlobalTokenData | undefined,
			outcome: EnsureFreshResult["outcome"],
		): EnsureFreshResult => ({
			globalToken: from?.globalToken ?? null,
			globalTokenExpiresAt: from?.globalTokenExpiresAt ?? null,
			outcome,
		});
		if (!store) {
			return result(store, "absent");
		}
		// Unknown expiry is left to the alarm, rather than refreshing every call.
		const expiresAt = store.globalTokenExpiresAt ?? Number.POSITIVE_INFINITY;
		const timeLeft = expiresAt - Date.now();
		if (timeLeft > ON_USE_REFRESH_MIN_VALIDITY_MS) {
			return result(store, "fresh");
		}
		// Can't be refreshed any more; the alarm stops for these on its own.
		if (timeLeft <= 0) {
			return result(store, "expired");
		}
		if (store.refreshRejected) {
			return result(store, "rejected");
		}
		const outcome = await this.refreshOnce("on-use");
		return result(
			await this.state.storage.get<GlobalTokenData>(GLOBAL_TOKEN_KEY),
			outcome,
		);
	}

	private refreshOnce(reason: RefreshReason): Promise<RefreshOutcome> {
		if (!this.refreshInFlight) {
			this.refreshInFlight = this.refreshGlobalAndOrgTokens(reason).finally(
				() => {
					this.refreshInFlight = null;
				},
			);
		}
		return this.refreshInFlight;
	}

	private async refreshGlobalAndOrgTokens(
		reason: RefreshReason,
	): Promise<RefreshOutcome> {
		const store =
			await this.state.storage.get<GlobalTokenData>(GLOBAL_TOKEN_KEY);
		if (!store) {
			// Abandoned/never seeded — keep-warm state was already gone.
			console.log(
				`[keepwarm-debug] ${this.userKey()} ${reason} refresh but no store present (nothing to refresh)`,
			);
			return "absent";
		}

		console.log(
			`[keepwarm-debug] ${this.userKey()} ${reason} refresh: ${tokenHealth(store)}`,
		);

		// The cluster only refreshes with a valid access token, so an expired one
		// is a dead session: stop refreshing; the user's next call asks for reauth.
		const expiresAt = store.globalTokenExpiresAt;
		if (typeof expiresAt === "number" && expiresAt <= Date.now()) {
			console.error(
				`[keepwarm-debug] ${this.userKey()} TOKEN EXPIRED before ${reason} refresh (expiredBy=${asDuration(Date.now() - expiresAt)}); stopping keep-warm, user will reauth. ${tokenHealth(store)}`,
			);
			await this.stopRefreshing(store);
			return "expired";
		}

		try {
			const refreshed = await refreshGlobalToken({
				instanceUrl: store.instanceUrl,
				globalToken: store.globalToken,
				globalRefreshToken: store.globalRefreshToken,
			});
			// May be unknown. Never keep the old token's expiry instead: it would
			// re-fire the alarm at once and keep refreshing.
			const newExpiresAt = refreshed.globalTokenExpiresAt;
			// Re-read: a tool call may have bumped lastSeenAt while this was in flight.
			const latest =
				await this.state.storage.get<GlobalTokenData>(GLOBAL_TOKEN_KEY);
			await this.state.storage.put<GlobalTokenData>(GLOBAL_TOKEN_KEY, {
				globalToken: refreshed.globalToken,
				globalRefreshToken: refreshed.globalRefreshToken,
				instanceUrl: store.instanceUrl,
				globalTokenExpiresAt: newExpiresAt,
				lastSeenAt: latest?.lastSeenAt ?? store.lastSeenAt,
				consecutiveRefreshFailures: 0,
				lastRefreshOkAt: Date.now(),
			});
			// Keep the org token warm too, so an active session never hits an expired
			// org token mid-conversation. If that failed, refresh again soon: with a
			// 24 h token the next refresh would come after the org token expires.
			const orgTokenOk = await this.refreshOrgTokenIfDue(
				store.instanceUrl,
				refreshed.globalToken,
				newExpiresAt,
			);
			const now = Date.now();
			const scheduledAt = nextRefreshAt(newExpiresAt, now);
			const refreshAt = orgTokenOk
				? scheduledAt
				: Math.min(scheduledAt, now + RETRY_MAX_DELAY_MS);
			console.log(
				`[keepwarm-debug] ${this.userKey()} ${reason} refresh OK: ${tokPrefix(store.globalToken)} -> ${tokPrefix(refreshed.globalToken)} newExpiresIn=${
					typeof newExpiresAt === "number"
						? asDuration(newExpiresAt - now)
						: "unknown"
				} nextRefreshIn=${asDuration(refreshAt - now)} cluster=${store.instanceUrl}`,
			);
			await this.state.storage.setAlarm(refreshAt);
			return "refreshed";
		} catch (error) {
			// 401/403: the cluster refused the refresh token (revoked, or the user
			// lost access). Retrying won't help; the token works until it expires.
			const rejected = isAccessDenied(error);
			const failures = (store.consecutiveRefreshFailures ?? 0) + 1;
			const latest =
				(await this.state.storage.get<GlobalTokenData>(GLOBAL_TOKEN_KEY)) ??
				store;
			await this.state.storage.put<GlobalTokenData>(GLOBAL_TOKEN_KEY, {
				...latest,
				consecutiveRefreshFailures: failures,
				refreshRejected: rejected,
			});
			const errText = error instanceof Error ? error.message : String(error);
			if (rejected) {
				console.error(
					`[keepwarm-debug] ${this.userKey()} ${reason} refresh REJECTED (consecutive=${failures}); stopping keep-warm, user will reauth when the token expires: ${tokenHealth(store)} cluster=${store.instanceUrl} err=${errText}`,
				);
				await this.stopRefreshing(store);
				return "rejected";
			}
			const now = Date.now();
			const retryAt = retryRefreshAt(failures, expiresAt, now);
			console.error(
				`[keepwarm-debug] ${this.userKey()} ${reason} refresh FAILED (consecutive=${failures}), retry in ${asDuration(retryAt - now)}: ${tokenHealth(store)} cluster=${store.instanceUrl} err=${errText}`,
			);
			await this.state.storage.setAlarm(retryAt);
			return "failed";
		}
	}

	// Stop refreshing, but leave the alarm set for the idle cutoff, so the stored
	// tokens are still deleted once the user has been idle that long.
	private async stopRefreshing(store: GlobalTokenData): Promise<void> {
		const now = Date.now();
		const idleCutoffAt = (store.lastSeenAt ?? now) + SESSION_IDLE_TTL_MS;
		await this.state.storage.setAlarm(
			Math.max(now + MIN_ALARM_DELAY_MS, idleCutoffAt),
		);
	}

	// Re-mint the active org token from a freshly refreshed global token, unless it
	// outlives that one with margin (see ORG_TOKEN_MIN_MARGIN_MS). No-op if no org is
	// active. On failure, keeps the existing org token; never throws (the global
	// refresh must still commit and the alarm re-arm). Returns false only when the
	// re-mint failed and is worth retrying soon.
	private async refreshOrgTokenIfDue(
		instanceUrl: string,
		globalToken: string,
		globalTokenExpiresAt: number | undefined,
	): Promise<boolean> {
		const [activeOrgId, orgTokenExpiresAt = 0] = await Promise.all([
			this.state.storage.get<string>(ACTIVE_ORG_KEY),
			this.state.storage.get<number>(ORG_TOKEN_EXPIRES_AT_KEY),
		]);
		const keepIfExpiresAfter =
			(globalTokenExpiresAt ?? Date.now()) + ORG_TOKEN_MIN_MARGIN_MS;
		if (!activeOrgId || orgTokenExpiresAt >= keepIfExpiresAfter) {
			return true;
		}
		try {
			const orgToken = await fetchOrgToken({
				instanceUrl,
				bearerToken: globalToken,
				orgId: activeOrgId,
			});
			await this.state.storage.put({
				[ORG_TOKEN_KEY]: orgToken,
				[ORG_TOKEN_EXPIRES_AT_KEY]: Date.now() + ORG_TOKEN_VALIDITY_MS,
			});
			return true;
		} catch (error) {
			console.error(
				"Keep-warm org-token re-mint failed; keeping existing token, will retry at the next refresh:",
				error instanceof Error ? error.message : String(error),
			);
			// The user lost access to the org: retrying soon won't help.
			return isAccessDenied(error);
		}
	}

	async alarm(): Promise<void> {
		const store =
			await this.state.storage.get<GlobalTokenData>(GLOBAL_TOKEN_KEY);
		if (
			store?.lastSeenAt != null &&
			Date.now() - store.lastSeenAt >= SESSION_IDLE_TTL_MS
		) {
			console.log(
				`[keepwarm-debug] ${this.userKey()} idle past ${asDuration(SESSION_IDLE_TTL_MS)} TTL; ABANDONING (expected early-reauth cause): idle=${asDuration(Date.now() - store.lastSeenAt)} ${tokenHealth(store)}`,
			);
			await this.state.storage.delete([
				GLOBAL_TOKEN_KEY,
				ACTIVE_ORG_KEY,
				ORG_TOKEN_KEY,
				ORG_TOKEN_EXPIRES_AT_KEY,
			]);
			return;
		}
		await this.refreshOnce("alarm");
	}
}
