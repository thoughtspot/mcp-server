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

// The alarm refreshes the cluster token with 30% of its life left, kept between
// 3 min and 2 h: a 10-minute token 7 min after it was issued, a 24-hour one after
// 22 h. A failed refresh has that long to be retried before the user must sign in
// again. A tool call refreshes it too, but only in the last 3 min, in case the
// alarm was late.
const REFRESH_LEAD_FRACTION = 0.3;
const MIN_REFRESH_LEAD_MS = 3 * 60 * 1000;
const MAX_REFRESH_LEAD_MS = 2 * 60 * 60 * 1000;
// Floor on every alarm delay, so a bad expiry can never spin the alarm.
export const MIN_ALARM_DELAY_MS = 10 * 1000;
// Expiry unknown: refresh soon, which learns the real expiry from the response.
export const UNKNOWN_EXPIRY_REFRESH_DELAY_MS = 5 * 60 * 1000;
// A failed refresh is retried with backoff (30 s doubling, capped at 15 min),
// only while the current token is still valid.
export const RETRY_BASE_DELAY_MS = 30 * 1000;
export const RETRY_MAX_DELAY_MS = 15 * 60 * 1000;
// A token with unknown expiry has no such end, so stop after this many failures
// in a row (about 75 min).
export const MAX_UNKNOWN_EXPIRY_FAILURES = 10;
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
	// Set after a failed refresh: nothing asks the cluster again before this time.
	nextRefreshAttemptAt?: number;
	// For diagnosing early reauth.
	lastRefreshOkAt?: number;
};

// refreshed: new token stored. failed: refresh failed, retry scheduled.
// expired: the token had already expired, so it can no longer be refreshed.
// absent: no token stored.
type RefreshOutcome = "refreshed" | "failed" | "expired" | "absent";

// fresh: no refresh needed. waiting: the last refresh failed and the next one is
// not due yet.
export type EnsureFreshResult = {
	globalToken: string | null;
	globalTokenExpiresAt: number | null;
	outcome: "fresh" | "waiting" | RefreshOutcome;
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

// The cluster answers 400 or 403 when the user can't access the org. A 401 is about
// the cluster token instead.
const isOrgAccessDenied = (error: unknown): boolean =>
	error instanceof ThoughtSpotApiError &&
	(error.status === 400 || error.status === 403);

export const isExpired = (token: {
	globalTokenExpiresAt?: number | null;
}): boolean =>
	typeof token.globalTokenExpiresAt === "number" &&
	token.globalTokenExpiresAt <= Date.now();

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

				// Returns the global token to use. Stores the session's sign-in token
				// (the grant) first if nothing valid is stored, and refreshes a token
				// about to expire.
				case "POST /ensure-fresh": {
					const { grant } = (await request.json()) as {
						grant?: GlobalTokenData;
					};
					return Response.json(await this.ensureFresh(grant));
				}

				// Both /global-token-data routes are only for servers still on the
				// previous release, which reach this store for some seconds during a
				// deploy. Remove them in the next release.
				case "GET /global-token-data": {
					const store =
						await this.state.storage.get<GlobalTokenData>(GLOBAL_TOKEN_KEY);
					return Response.json({
						globalToken: store?.globalToken ?? null,
						globalTokenExpiresAt: store?.globalTokenExpiresAt ?? null,
					});
				}

				case "POST /global-token-data": {
					await this.storeGrantIfNeeded(
						(await request.json()) as GlobalTokenData,
					);
					return Response.json({ ok: true });
				}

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

	// Stores the grant's token only when nothing valid is stored. Every session sends
	// its grant on every use, so it must never replace a token refreshed since then.
	private async storeGrantIfNeeded(grant: GlobalTokenData): Promise<void> {
		const existing =
			await this.state.storage.get<GlobalTokenData>(GLOBAL_TOKEN_KEY);
		const canReplace =
			!existing ||
			(isExpired(existing) && existing.globalToken !== grant.globalToken);
		if (!canReplace || isExpired(grant)) {
			return;
		}
		const now = Date.now();
		await this.state.storage.put<GlobalTokenData>(GLOBAL_TOKEN_KEY, {
			...grant,
			lastSeenAt: existing?.lastSeenAt ?? now,
		});
		const refreshAt = nextRefreshAt(grant.globalTokenExpiresAt, now);
		console.log(
			`[keepwarm-debug] ${this.userKey()} seeded token ${tokPrefix(grant.globalToken)}, arming alarm +${asDuration(refreshAt - now)}; ${tokenHealth(grant)}`,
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

	private async ensureFresh(
		grant?: GlobalTokenData,
	): Promise<EnsureFreshResult> {
		if (grant) {
			await this.storeGrantIfNeeded(grant);
		}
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
		// Can't be refreshed any more; the alarm stops for these on its own.
		if (isExpired(store)) {
			return result(store, "expired");
		}
		// Unknown expiry is left to the alarm, rather than refreshing every call.
		const now = Date.now();
		const expiresAt = store.globalTokenExpiresAt ?? Number.POSITIVE_INFINITY;
		if (expiresAt - now > MIN_REFRESH_LEAD_MS) {
			return result(store, "fresh");
		}
		if ((store.nextRefreshAttemptAt ?? 0) > now) {
			return result(store, "waiting");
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
			// org token mid-conversation.
			const refreshAt = await this.refreshOrgTokenIfDue(
				store.instanceUrl,
				refreshed.globalToken,
				newExpiresAt,
			);
			const now = Date.now();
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
			// Any status is retried, also 401/403: the cluster answers 401 for every
			// failed refresh, even when its identity provider was only unreachable.
			const now = Date.now();
			const failures = (store.consecutiveRefreshFailures ?? 0) + 1;
			const giveUp =
				expiresAt === undefined && failures >= MAX_UNKNOWN_EXPIRY_FAILURES;
			const retryAt = retryRefreshAt(failures, expiresAt, now);
			const latest =
				(await this.state.storage.get<GlobalTokenData>(GLOBAL_TOKEN_KEY)) ??
				store;
			await this.state.storage.put<GlobalTokenData>(GLOBAL_TOKEN_KEY, {
				...latest,
				consecutiveRefreshFailures: failures,
				nextRefreshAttemptAt: retryAt,
				// Count it as expired: calls then ask for a new sign-in instead of
				// using it.
				...(giveUp && { globalTokenExpiresAt: now }),
			});
			console.error(
				`[keepwarm-debug] ${this.userKey()} ${reason} refresh FAILED (consecutive=${failures}), ${giveUp ? "giving up, user will reauth" : `retry in ${asDuration(retryAt - now)}`}: ${tokenHealth(store)} cluster=${store.instanceUrl} err=${error instanceof Error ? error.message : String(error)}`,
			);
			if (giveUp) {
				await this.stopRefreshing(store);
				return "expired";
			}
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
	// refresh must still commit and the alarm re-arm). Returns when to refresh next:
	// as the global token needs, or sooner to retry a failed re-mint.
	private async refreshOrgTokenIfDue(
		instanceUrl: string,
		globalToken: string,
		globalTokenExpiresAt: number | undefined,
	): Promise<number> {
		const refreshAt = nextRefreshAt(globalTokenExpiresAt, Date.now());
		const [activeOrgId, orgTokenExpiresAt = 0] = await Promise.all([
			this.state.storage.get<string>(ACTIVE_ORG_KEY),
			this.state.storage.get<number>(ORG_TOKEN_EXPIRES_AT_KEY),
		]);
		const keepIfExpiresAfter =
			(globalTokenExpiresAt ?? Date.now()) + ORG_TOKEN_MIN_MARGIN_MS;
		if (!activeOrgId || orgTokenExpiresAt >= keepIfExpiresAfter) {
			return refreshAt;
		}
		try {
			const orgToken = await fetchOrgToken({
				instanceUrl,
				bearerToken: globalToken,
				orgId: activeOrgId,
			});
			// If the user switched org while this was in flight, that stored the new
			// org's own token, so drop this one.
			if (
				(await this.state.storage.get<string>(ACTIVE_ORG_KEY)) === activeOrgId
			) {
				await this.state.storage.put({
					[ORG_TOKEN_KEY]: orgToken,
					[ORG_TOKEN_EXPIRES_AT_KEY]: Date.now() + ORG_TOKEN_VALIDITY_MS,
				});
			}
			return refreshAt;
		} catch (error) {
			console.error(
				"Keep-warm org-token re-mint failed; keeping existing token, will retry at the next refresh:",
				error instanceof Error ? error.message : String(error),
			);
			// The user lost access to the org: retrying soon won't help.
			return isOrgAccessDenied(error)
				? refreshAt
				: Math.min(refreshAt, Date.now() + RETRY_MAX_DELAY_MS);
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
