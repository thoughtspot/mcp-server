import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { METRIC_NAMES } from "../../src/metrics/runtime/metric-types";
import {
	MAX_UNKNOWN_EXPIRY_FAILURES,
	MIN_ALARM_DELAY_MS,
	RETRY_BASE_DELAY_MS,
	RETRY_MAX_DELAY_MS,
	UNKNOWN_EXPIRY_REFRESH_DELAY_MS,
	UserTokenStoreSQLite,
	nextRefreshAt,
	retryRefreshAt,
} from "../../src/servers/user-token-store-server";
import {
	TOKEN_REQUEST_TIMEOUT_MS,
	jwtExpiryMs,
} from "../../src/services/clients/thoughtspot-token-client";

// ---------------------------------------------------------------------------
// Helpers (mirror the conversation-storage mock; this DO uses the same
// DurableObjectState storage + alarm surface).
// ---------------------------------------------------------------------------

function createMockStorage() {
	const store = new Map<string, unknown>();
	let alarm: number | null = null;

	return {
		store,
		get alarm() {
			return alarm;
		},
		storage: {
			get: vi.fn(
				async <T>(
					keyOrKeys: string | string[],
				): Promise<T | undefined | Map<string, T>> => {
					if (Array.isArray(keyOrKeys)) {
						const result = new Map<string, T>();
						for (const key of keyOrKeys) {
							if (store.has(key)) {
								result.set(key, store.get(key) as T);
							}
						}
						return result;
					}
					return store.get(keyOrKeys) as T | undefined;
				},
			),
			put: vi.fn(
				async (
					keyOrEntries: string | Record<string, unknown>,
					value?: unknown,
				): Promise<void> => {
					if (typeof keyOrEntries === "string") {
						store.set(keyOrEntries, value);
					} else {
						for (const [k, v] of Object.entries(keyOrEntries)) {
							store.set(k, v);
						}
					}
				},
			),
			delete: vi.fn(async (keyOrKeys: string | string[]): Promise<void> => {
				const keys = Array.isArray(keyOrKeys) ? keyOrKeys : [keyOrKeys];
				for (const key of keys) {
					store.delete(key);
				}
			}),
			getAlarm: vi.fn(async (): Promise<number | null> => alarm),
			setAlarm: vi.fn(async (scheduledTime: number): Promise<void> => {
				alarm = scheduledTime;
			}),
			deleteAlarm: vi.fn(async (): Promise<void> => {
				alarm = null;
			}),
			deleteAll: vi.fn(async (): Promise<void> => {
				store.clear();
			}),
		},
	};
}

function createServer(
	mock: ReturnType<typeof createMockStorage>,
	env: Record<string, unknown> = {},
) {
	const state = {
		storage: mock.storage,
		id: { toString: () => "test-do-id-000000" },
		waitUntil: () => {},
	} as unknown as DurableObjectState;
	return new UserTokenStoreSQLite(state, env as unknown as Env);
}

// Unsigned JWT with the given payload (only the payload is ever read).
function fakeJwt(payload: Record<string, unknown>): string {
	const b64url = (v: unknown) =>
		Buffer.from(JSON.stringify(v)).toString("base64url");
	return `${b64url({ alg: "none" })}.${b64url(payload)}.sig`;
}

function makeRequest(
	method: string,
	operation: string,
	body?: unknown,
): Request {
	const url = `https://example.com/storage/__active_org__/${operation}`;
	return new Request(url, {
		method,
		headers: body ? { "Content-Type": "application/json" } : {},
		body: body ? JSON.stringify(body) : undefined,
	});
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("UserTokenStoreSQLite", () => {
	let mock: ReturnType<typeof createMockStorage>;
	let server: UserTokenStoreSQLite;

	beforeEach(() => {
		mock = createMockStorage();
		server = createServer(mock);
	});

	describe("routing", () => {
		it("returns 404 for an unknown route", async () => {
			const res = await server.fetch(makeRequest("GET", "unknown"));
			expect(res.status).toBe(404);
		});

		it("returns 404 for a valid operation with the wrong HTTP method", async () => {
			const res = await server.fetch(makeRequest("DELETE", "ensure-fresh"));
			expect(res.status).toBe(404);
		});
	});

	describe("active-org-id-and-token", () => {
		it("returns nulls when nothing is set", async () => {
			const res = await server.fetch(
				makeRequest("GET", "active-org-id-and-token"),
			);
			expect(await res.json()).toEqual({
				activeOrgId: null,
				activeOrgToken: null,
			});
		});

		it("sets the active org and (optional) token", async () => {
			await server.fetch(
				makeRequest("POST", "active-org-id-and-token", {
					activeOrgId: "101",
					activeOrgToken: "org-tok",
				}),
			);
			const res = await server.fetch(
				makeRequest("GET", "active-org-id-and-token"),
			);
			expect(await res.json()).toEqual({
				activeOrgId: "101",
				activeOrgToken: "org-tok",
			});
		});

		it("clears the stored token when set without one (org change)", async () => {
			await server.fetch(
				makeRequest("POST", "active-org-id-and-token", {
					activeOrgId: "101",
					activeOrgToken: "org-tok",
				}),
			);
			// Re-set the active org with no token -> token must be cleared.
			await server.fetch(
				makeRequest("POST", "active-org-id-and-token", { activeOrgId: "202" }),
			);
			expect(mock.store.has("active-org-token")).toBe(false);
			expect(mock.store.get("active-org-id")).toBe("202");
		});

		it("PRESERVES the stored token when re-setting the SAME org id (fan-out safety)", async () => {
			await server.fetch(
				makeRequest("POST", "active-org-id-and-token", {
					activeOrgId: "101",
					activeOrgToken: "org-tok",
				}),
			);
			// A concurrent/cold-start sibling re-asserts the same active org with no
			// token (postInit default path). The token another session just minted
			// must NOT be deleted, or the fan-out would thrash re-minting.
			await server.fetch(
				makeRequest("POST", "active-org-id-and-token", { activeOrgId: "101" }),
			);
			expect(mock.store.get("active-org-token")).toBe("org-tok");
			expect(mock.store.get("active-org-id")).toBe("101");
		});

		describe("with onlyIfNoOtherActiveOrg (a re-created token)", () => {
			const recreated = (activeOrgId: string, activeOrgToken: string) =>
				server.fetch(
					makeRequest("POST", "active-org-id-and-token", {
						activeOrgId,
						activeOrgToken,
						onlyIfNoOtherActiveOrg: true,
					}),
				);

			it("keeps another active org and its token", async () => {
				mock.store.set("active-org-id", "7");
				mock.store.set("active-org-token", "org-7-token");
				const res = await recreated("0", "org-0-token");
				expect(res.status).toBe(200);
				expect(mock.store.get("active-org-id")).toBe("7");
				expect(mock.store.get("active-org-token")).toBe("org-7-token");
			});

			it("stores the token when no org is active", async () => {
				await recreated("0", "org-0-token");
				expect(mock.store.get("active-org-id")).toBe("0");
				expect(mock.store.get("active-org-token")).toBe("org-0-token");
			});

			it("stores the token when the same org is active", async () => {
				mock.store.set("active-org-id", "0");
				await recreated("0", "org-0-token");
				expect(mock.store.get("active-org-token")).toBe("org-0-token");
			});
		});
	});

	describe("keep-warm token store", () => {
		const MIN_MS = 60 * 1000;
		const TEN_MIN_MS = 10 * MIN_MS;
		const HOUR_MS = 60 * MIN_MS;
		const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;

		// Freeze the clock so alarm times can be checked exactly. On a whole second,
		// because that is all a JWT's exp can hold.
		beforeEach(() =>
			vi.useFakeTimers({ toFake: ["Date"], now: 1_800_000_000_000 }),
		);
		afterEach(() => vi.useRealTimers());

		// The refresh alarm is set for 3 min before the given expiry.
		function expectAlarmBefore(expiresAt: number) {
			expect(mock.alarm).toBe(expiresAt - 3 * MIN_MS);
		}

		function seedBody(overrides: Record<string, unknown> = {}) {
			return {
				globalToken: "access-1",
				globalRefreshToken: "refresh-1",
				instanceUrl: "https://ts.cloud",
				...overrides,
			};
		}

		// Stores a sign-in token the way a session does. One with under 10 minutes
		// left (or already expired) is stored as if it was issued 10 minutes before
		// its expiry, so storing it never triggers a refresh.
		const seed = async (
			overrides: { globalToken?: string; globalTokenExpiresAt?: number } = {},
		) => {
			const now = Date.now();
			const issuedAt =
				(overrides.globalTokenExpiresAt ?? Number.POSITIVE_INFINITY) -
				TEN_MIN_MS;
			vi.setSystemTime(Math.min(now, issuedAt));
			const res = await server.fetch(
				makeRequest("POST", "global-token-data", seedBody(overrides)),
			);
			vi.setSystemTime(now);
			return res;
		};

		it("seeds a 10-minute token and arms the alarm 3 min before its expiry", async () => {
			const before = Date.now();
			const res = await seed({ globalTokenExpiresAt: before + TEN_MIN_MS });
			expect(res.status).toBe(200);
			expectAlarmBefore(before + TEN_MIN_MS);
		});

		it("seeds a 24-hour token and arms the alarm 2 h before its expiry", async () => {
			const before = Date.now();
			await seed({ globalTokenExpiresAt: before + 24 * HOUR_MS });
			expect(mock.alarm).toBe(before + 22 * HOUR_MS);
		});

		it("seeds a token with no known expiry and refreshes it in ~5 min to learn it", async () => {
			const before = Date.now();
			await seed();
			expect(mock.alarm).toBe(before + UNKNOWN_EXPIRY_REFRESH_DELAY_MS);
		});

		it("stamps lastSeenAt on first seed but preserves it on re-seeds", async () => {
			await seed();
			const after1 = mock.store.get("global-token-details") as {
				lastSeenAt?: number;
			};
			expect(typeof after1.lastSeenAt).toBe("number");
			const first = after1.lastSeenAt;
			await seed();
			const after2 = mock.store.get("global-token-details") as {
				lastSeenAt?: number;
			};
			expect(after2.lastSeenAt).toBe(first);
		});

		it("refreshes the token and re-arms from the NEW token's expiry", async () => {
			await seed({ globalTokenExpiresAt: Date.now() + 3 * MIN_MS });
			const newExpiry = Date.now() + TEN_MIN_MS;
			const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
				new Response(
					JSON.stringify({
						token: "access-2",
						refreshToken: "refresh-2",
						tokenExpiryDuration: newExpiry,
					}),
					{ status: 200 },
				),
			);
			await server.alarm();
			fetchSpy.mockRestore();

			const stored = mock.store.get("global-token-details") as {
				globalToken: string;
				globalRefreshToken: string;
				globalTokenExpiresAt: number;
			};
			expect(stored.globalToken).toBe("access-2");
			expect(stored.globalRefreshToken).toBe("refresh-2");
			expect(stored.globalTokenExpiresAt).toBe(newExpiry);
			expectAlarmBefore(newExpiry);
		});

		it("retries with backoff (does NOT stop) when a refresh fails, leaving the old token", async () => {
			await seed({ globalTokenExpiresAt: Date.now() + HOUR_MS });
			const fetchSpy = vi
				.spyOn(globalThis, "fetch")
				.mockResolvedValue(new Response("nope", { status: 503 }));
			await server.alarm();
			// Old token kept (reads still work); first retry in ~30 s.
			const stored = mock.store.get("global-token-details") as {
				globalToken: string;
				consecutiveRefreshFailures: number;
			};
			expect(stored.globalToken).toBe("access-1");
			expect(stored.consecutiveRefreshFailures).toBe(1);
			expect(mock.alarm).toBe(Date.now() + RETRY_BASE_DELAY_MS);

			// Second failure doubles the delay.
			await server.alarm();
			fetchSpy.mockRestore();
			expect(mock.alarm).toBe(Date.now() + 2 * RETRY_BASE_DELAY_MS);
		});

		it("abandons the session (deletes token + active-org, no re-arm) after 14 idle days", async () => {
			// Seed, then also set active-org state and back-date lastSeenAt past the TTL.
			await seed();
			await server.fetch(
				makeRequest("POST", "active-org-id-and-token", {
					activeOrgId: "101",
					activeOrgToken: "org-tok",
				}),
			);
			const stored = mock.store.get("global-token-details") as Record<
				string,
				unknown
			>;
			mock.store.set("global-token-details", {
				...stored,
				lastSeenAt: Date.now() - FOURTEEN_DAYS_MS - 1000,
			});
			mock.storage.setAlarm.mockClear();
			const fetchSpy = vi.spyOn(globalThis, "fetch");

			await server.alarm();

			// Token + active-org state deleted; refresh NOT attempted; alarm NOT re-armed.
			expect(mock.store.has("global-token-details")).toBe(false);
			expect(mock.store.has("active-org-id")).toBe(false);
			expect(mock.store.has("active-org-token")).toBe(false);
			expect(fetchSpy).not.toHaveBeenCalled();
			expect(mock.storage.setAlarm).not.toHaveBeenCalled();
			fetchSpy.mockRestore();
		});

		it("POST /touch records activity, throttled to ~1/hour", async () => {
			await seed();
			// Back-date lastSeenAt > 1h so the next touch writes.
			const stored = mock.store.get("global-token-details") as Record<
				string,
				unknown
			>;
			const oldSeen = Date.now() - 2 * 60 * 60 * 1000;
			mock.store.set("global-token-details", {
				...stored,
				lastSeenAt: oldSeen,
			});

			await server.fetch(makeRequest("POST", "last-seen"));
			const afterFirst = (
				mock.store.get("global-token-details") as { lastSeenAt: number }
			).lastSeenAt;
			expect(afterFirst).toBeGreaterThan(oldSeen);

			// A second immediate touch is within the throttle window -> no change.
			await server.fetch(makeRequest("POST", "last-seen"));
			const afterSecond = (
				mock.store.get("global-token-details") as { lastSeenAt: number }
			).lastSeenAt;
			expect(afterSecond).toBe(afterFirst);
		});

		it("POST /touch is a no-op when no token store exists", async () => {
			const res = await server.fetch(makeRequest("POST", "last-seen"));
			expect(res.status).toBe(200);
			expect(mock.store.has("global-token-details")).toBe(false);
		});

		it("POST /touch writes immediately when there is no prior lastSeenAt", async () => {
			// Write a token store WITHOUT lastSeenAt directly (legacy / never-touched).
			mock.store.set("global-token-details", {
				globalToken: "access-1",
				globalRefreshToken: "refresh-1",
				instanceUrl: "https://ts.cloud",
			});

			await server.fetch(makeRequest("POST", "last-seen"));
			const after = mock.store.get("global-token-details") as {
				lastSeenAt?: number;
			};
			expect(typeof after.lastSeenAt).toBe("number");
		});

		it("refreshes (does NOT abandon) when idle is just under the 14-day TTL", async () => {
			await seed();
			const stored = mock.store.get("global-token-details") as Record<
				string,
				unknown
			>;
			// One hour short of the TTL — must still refresh, not delete.
			mock.store.set("global-token-details", {
				...stored,
				lastSeenAt: Date.now() - (FOURTEEN_DAYS_MS - 60 * 60 * 1000),
			});
			const fetchSpy = vi
				.spyOn(globalThis, "fetch")
				.mockResolvedValue(
					new Response(JSON.stringify({ token: "access-2" }), { status: 200 }),
				);

			await server.alarm();
			fetchSpy.mockRestore();

			expect(mock.store.has("global-token-details")).toBe(true);
			const after = mock.store.get("global-token-details") as {
				globalToken: string;
			};
			expect(after.globalToken).toBe("access-2");
			expect(mock.alarm).not.toBeNull();
		});

		it("recovers on the next interval: failure then success re-arms cleanly", async () => {
			await seed();

			// First alarm: refresh fails -> old token kept, alarm re-armed.
			const failSpy = vi
				.spyOn(globalThis, "fetch")
				.mockResolvedValue(new Response("err", { status: 503 }));
			await server.alarm();
			failSpy.mockRestore();
			expect(
				(mock.store.get("global-token-details") as { globalToken: string })
					.globalToken,
			).toBe("access-1");
			expect(mock.alarm).not.toBeNull();

			// Second alarm: refresh succeeds -> token updated, still armed.
			const okSpy = vi
				.spyOn(globalThis, "fetch")
				.mockResolvedValue(
					new Response(JSON.stringify({ token: "access-2" }), { status: 200 }),
				);
			await server.alarm();
			okSpy.mockRestore();
			expect(
				(mock.store.get("global-token-details") as { globalToken: string })
					.globalToken,
			).toBe("access-2");
			expect(mock.alarm).not.toBeNull();
		});

		it("preserves lastSeenAt across a successful refresh", async () => {
			await seed();
			const seen = Date.now() - 3 * 60 * 60 * 1000;
			const stored = mock.store.get("global-token-details") as Record<
				string,
				unknown
			>;
			mock.store.set("global-token-details", { ...stored, lastSeenAt: seen });
			const fetchSpy = vi
				.spyOn(globalThis, "fetch")
				.mockResolvedValue(
					new Response(JSON.stringify({ token: "access-2" }), { status: 200 }),
				);

			await server.alarm();
			fetchSpy.mockRestore();

			const after = mock.store.get("global-token-details") as {
				globalToken: string;
				lastSeenAt: number;
			};
			expect(after.globalToken).toBe("access-2");
			expect(after.lastSeenAt).toBe(seen); // activity tracking survives refresh
		});

		it("reads the new expiry from the JWT when the refresh response omits it", async () => {
			await seed({ globalTokenExpiresAt: Date.now() + 2 * MIN_MS });
			const expSec = Math.floor((Date.now() + TEN_MIN_MS) / 1000);
			const jwt = fakeJwt({ exp: expSec });
			const fetchSpy = vi
				.spyOn(globalThis, "fetch")
				.mockResolvedValue(
					new Response(JSON.stringify({ token: jwt }), { status: 200 }),
				);

			await server.alarm();
			fetchSpy.mockRestore();

			const after = mock.store.get("global-token-details") as {
				globalToken: string;
				globalTokenExpiresAt?: number;
			};
			expect(after.globalToken).toBe(jwt);
			expect(after.globalTokenExpiresAt).toBe(expSec * 1000);
			expectAlarmBefore(expSec * 1000);
		});

		it("never keeps the OLD token's expiry (that would re-fire the alarm at once)", async () => {
			const oldExpiry = Date.now() + 2 * MIN_MS;
			await seed({ globalTokenExpiresAt: oldExpiry });
			// Response has a non-JWT token and NO tokenExpiryDuration.
			const fetchSpy = vi
				.spyOn(globalThis, "fetch")
				.mockResolvedValue(
					new Response(JSON.stringify({ token: "access-2" }), { status: 200 }),
				);
			const before = Date.now();
			await server.alarm();
			fetchSpy.mockRestore();

			const after = mock.store.get("global-token-details") as {
				globalToken: string;
				globalTokenExpiresAt?: number;
			};
			expect(after.globalToken).toBe("access-2");
			expect(after.globalTokenExpiresAt).toBeUndefined();
			// Unknown expiry: refresh again in ~5 min, not straight away.
			expect(mock.alarm).toBe(before + UNKNOWN_EXPIRY_REFRESH_DELAY_MS);
		});

		it("seeding twice does not stack alarms (idempotent arm)", async () => {
			await seed();
			mock.storage.setAlarm.mockClear();
			// Re-seed (e.g. a later connect) — alarm already armed, must not re-arm.
			await seed();
			expect(mock.storage.setAlarm).not.toHaveBeenCalled();
		});

		// Pretend the stored org token was minted this long ago.
		const backdateOrgMint = (ageMs: number) =>
			mock.store.set(
				"active-org-token-expires-at",
				Date.now() - ageMs + 24 * HOUR_MS,
			);

		// Route a keep-warm fetch by URL: the org-token mint hits auth/token/fetch,
		// everything else is the global gettoken?refresh refresh.
		const routeKeepWarm = (opts: {
			global: Response;
			orgToken?: string;
			orgStatus?: number;
		}) =>
			vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any) => {
				const url = typeof input === "string" ? input : input.url;
				if (url.includes("auth/token/fetch")) {
					if ((opts.orgStatus ?? 200) !== 200) {
						return new Response("nope", { status: opts.orgStatus });
					}
					return new Response(
						JSON.stringify({ data: { token: opts.orgToken ?? "org-2" } }),
						{ status: 200 },
					);
				}
				return opts.global.clone();
			});

		it("re-mints the active org token from the fresh global token on refresh", async () => {
			await seed();
			await server.fetch(
				makeRequest("POST", "active-org-id-and-token", {
					activeOrgId: "101",
					activeOrgToken: "org-1",
				}),
			);
			backdateOrgMint(13 * HOUR_MS);
			const spy = routeKeepWarm({
				global: new Response(JSON.stringify({ token: "access-2" }), {
					status: 200,
				}),
				orgToken: "org-2",
			});
			await server.alarm();

			// Org token overwritten with the freshly minted one; mint used the new
			// global token and the 24h validity, with no org header.
			expect(mock.store.get("active-org-token")).toBe("org-2");
			const mintCall = spy.mock.calls.find((c) =>
				String(c[0]).includes("auth/token/fetch"),
			);
			expect(mintCall).toBeDefined();
			const [mintUrl, mintInit] = mintCall as [string, any];
			expect(mintUrl).toContain("org_identifier=101");
			expect(mintUrl).toContain(`validity_time_in_sec=${24 * 60 * 60}`);
			expect(mintInit.headers.Authorization).toBe("Bearer access-2");
			spy.mockRestore();
		});

		it("does NOT mint an org token when no org is active", async () => {
			await seed();
			const spy = routeKeepWarm({
				global: new Response(JSON.stringify({ token: "access-2" }), {
					status: 200,
				}),
			});
			await server.alarm();

			const minted = spy.mock.calls.some((c) =>
				String(c[0]).includes("auth/token/fetch"),
			);
			expect(minted).toBe(false);
			spy.mockRestore();
		});

		it("keeps the old global token when the refresh returns 200 but no token", async () => {
			await seed();
			// 200 with an empty body — no token field — must be treated as a failure.
			const spy = vi
				.spyOn(globalThis, "fetch")
				.mockResolvedValue(new Response(JSON.stringify({}), { status: 200 }));
			await server.alarm();

			expect(
				(mock.store.get("global-token-details") as { globalToken: string })
					.globalToken,
			).toBe("access-1");
			expect(mock.alarm).not.toBeNull();
			spy.mockRestore();
		});

		it("keeps the existing org token when the mint returns 200 but no token", async () => {
			await seed();
			await server.fetch(
				makeRequest("POST", "active-org-id-and-token", {
					activeOrgId: "101",
					activeOrgToken: "org-1",
				}),
			);
			backdateOrgMint(13 * HOUR_MS);
			// Global refresh succeeds; the org mint returns 200 with an empty body
			// (no token) — the re-mint must fail gracefully and leave the old token.
			const spy = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(async (input: any) => {
					const url = typeof input === "string" ? input : input.url;
					if (url.includes("auth/token/fetch")) {
						return new Response(JSON.stringify({ data: {} }), { status: 200 });
					}
					return new Response(JSON.stringify({ token: "access-2" }), {
						status: 200,
					});
				});
			await server.alarm();

			expect(
				(mock.store.get("global-token-details") as { globalToken: string })
					.globalToken,
			).toBe("access-2");
			expect(mock.store.get("active-org-token")).toBe("org-1");
			expect(mock.alarm).not.toBeNull();
			spy.mockRestore();
		});

		it("keeps the existing org token (no reactive re-mint) when the mint fails", async () => {
			await seed();
			await server.fetch(
				makeRequest("POST", "active-org-id-and-token", {
					activeOrgId: "101",
					activeOrgToken: "org-1",
				}),
			);
			backdateOrgMint(13 * HOUR_MS);
			const spy = routeKeepWarm({
				global: new Response(JSON.stringify({ token: "access-2" }), {
					status: 200,
				}),
				orgStatus: 500,
			});
			await server.alarm();

			// Global refresh still committed; the existing org token is left intact
			// (the next refresh retries the mint); the active org is unchanged and
			// the alarm is re-armed.
			expect(
				(mock.store.get("global-token-details") as { globalToken: string })
					.globalToken,
			).toBe("access-2");
			expect(mock.store.get("active-org-token")).toBe("org-1");
			expect(mock.store.get("active-org-id")).toBe("101");
			expect(mock.alarm).not.toBeNull();
			spy.mockRestore();
		});

		// Refreshing has stopped; the only alarm left is the idle cutoff's.
		function expectAlarmAtIdleCutoff() {
			const { lastSeenAt } = mock.store.get("global-token-details") as {
				lastSeenAt: number;
			};
			expect(mock.alarm).toBe(lastSeenAt + FOURTEEN_DAYS_MS);
		}

		it("stops refreshing (no cluster call) when the token has already expired", async () => {
			await seed({ globalTokenExpiresAt: Date.now() - 1000 });
			const fetchSpy = vi.spyOn(globalThis, "fetch");
			await server.alarm();
			expect(fetchSpy).not.toHaveBeenCalled();
			expectAlarmAtIdleCutoff();
			// Kept for the reconnect path to inspect; it is never sent upstream.
			expect(mock.store.has("global-token-details")).toBe(true);
			fetchSpy.mockRestore();
		});

		// Runs the alarm each time it is due until it is only set for the idle cutoff.
		async function runAlarmsUntilStopped() {
			for (let i = 0; i < 50; i++) {
				vi.setSystemTime(mock.alarm as number);
				await server.alarm();
				if ((mock.alarm as number) - Date.now() > 24 * HOUR_MS) {
					return;
				}
			}
			throw new Error("the alarm never stopped refreshing");
		}

		// The cluster answers 401 for any failed refresh, also when its identity
		// provider is only briefly unreachable.
		it.each([401, 403, 503])(
			"keeps retrying a refresh answered %i until the token expires, then stops",
			async (status) => {
				await seed({ globalTokenExpiresAt: Date.now() + 3 * MIN_MS });
				const fetchSpy = vi
					.spyOn(globalThis, "fetch")
					.mockImplementation(async () => new Response("no", { status }));
				await server.alarm();
				expect(mock.alarm).toBe(Date.now() + RETRY_BASE_DELAY_MS);
				await runAlarmsUntilStopped();
				// At once, after 30 s, after 60 s more, and 10 s before expiry.
				expect(fetchSpy).toHaveBeenCalledTimes(4);
				fetchSpy.mockRestore();
				expectAlarmAtIdleCutoff();
			},
		);

		it("recovers when only the first refresh is answered 401", async () => {
			await seed({ globalTokenExpiresAt: Date.now() + 3 * MIN_MS });
			const fetchSpy = vi
				.spyOn(globalThis, "fetch")
				.mockResolvedValueOnce(new Response("no", { status: 401 }))
				.mockResolvedValueOnce(Response.json({ token: "access-2" }));
			await server.alarm();
			vi.setSystemTime(mock.alarm as number);
			await server.alarm();
			fetchSpy.mockRestore();
			expect(
				(mock.store.get("global-token-details") as { globalToken: string })
					.globalToken,
			).toBe("access-2");
		});

		it("gives up on a token with unknown expiry after a fixed number of failures", async () => {
			await seed();
			const fetchSpy = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(async () => new Response("no", { status: 401 }));
			await runAlarmsUntilStopped();
			expect(fetchSpy).toHaveBeenCalledTimes(MAX_UNKNOWN_EXPIRY_FAILURES);
			expectAlarmAtIdleCutoff();

			// The same token doesn't start it again; another one does.
			mock.storage.setAlarm.mockClear();
			await seed();
			expect(mock.storage.setAlarm).not.toHaveBeenCalled();
			await seed({ globalToken: "access-new" });
			expect(mock.alarm).toBe(Date.now() + UNKNOWN_EXPIRY_REFRESH_DELAY_MS);
			fetchSpy.mockRestore();
		});

		it("still deletes the stored tokens at the idle cutoff after refreshing has stopped", async () => {
			await seed({ globalTokenExpiresAt: Date.now() - 1000 });
			await server.alarm();
			expectAlarmAtIdleCutoff();

			vi.setSystemTime(mock.alarm as number);
			await server.alarm();
			expect(mock.store.has("global-token-details")).toBe(false);
		});

		describe("storing the sign-in token", () => {
			const stored = () =>
				mock.store.get("global-token-details") as Record<string, unknown>;
			const read = async () =>
				(
					await server.fetch(makeRequest("GET", "global-token-data"))
				).json() as Promise<{
					globalToken: string | null;
					globalTokenExpiresAt: number | null;
				}>;
			const write = (body: unknown) =>
				server.fetch(makeRequest("POST", "global-token-data", body));

			it("stores the sign-in token, sets the timer and returns the token", async () => {
				expect(await read()).toEqual({
					globalToken: null,
					globalTokenExpiresAt: null,
				});
				const signIn = seedBody({
					globalTokenExpiresAt: Date.now() + TEN_MIN_MS,
				});
				expect((await write(signIn)).ok).toBe(true);
				expect(await read()).toEqual({
					globalToken: signIn.globalToken,
					globalTokenExpiresAt: Date.now() + TEN_MIN_MS,
				});
				expectAlarmBefore(Date.now() + TEN_MIN_MS);
			});

			it("never replaces a valid token", async () => {
				await seed({ globalTokenExpiresAt: Date.now() + TEN_MIN_MS });
				const before = stored();
				await write(seedBody({ globalToken: "late-sign-in-token" }));
				expect(stored()).toEqual(before);
			});

			it("does not put the old token back when a session sends it after a refresh", async () => {
				const signIn = { globalTokenExpiresAt: Date.now() + 3 * MIN_MS };
				await seed(signIn);
				const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
					Response.json({
						token: "access-2",
						refreshToken: "refresh-2",
						tokenExpiryDuration: Date.now() + TEN_MIN_MS,
					}),
				);
				await server.alarm();
				const alarm = mock.alarm;
				await write(seedBody(signIn));
				fetchSpy.mockRestore();
				expect((await read()).globalToken).toBe("access-2");
				expect(stored()).toMatchObject({
					globalToken: "access-2",
					globalRefreshToken: "refresh-2",
				});
				expect(mock.alarm).toBe(alarm);
			});

			it("replaces a stored token that has expired", async () => {
				await seed({ globalTokenExpiresAt: Date.now() - 1000 });
				await seed({
					globalToken: "access-new",
					globalTokenExpiresAt: Date.now() + TEN_MIN_MS,
				});
				expect(stored().globalToken).toBe("access-new");
				expectAlarmBefore(Date.now() + TEN_MIN_MS);
			});

			it("does not store a sign-in token that has already expired", async () => {
				await write(seedBody({ globalTokenExpiresAt: Date.now() - 1000 }));
				expect(stored()).toBeUndefined();
			});

			it("sets the timer 10 s ahead for a sign-in token that is about to expire", async () => {
				await write(seedBody({ globalTokenExpiresAt: Date.now() + MIN_MS }));
				expect(mock.alarm).toBe(Date.now() + MIN_ALARM_DELAY_MS);
			});

			it("leaves refreshing to the timer: tool calls never ask the cluster", async () => {
				const signIn = { globalTokenExpiresAt: Date.now() + MIN_MS };
				await seed(signIn);
				const alarm = mock.alarm;
				const fetchSpy = vi.spyOn(globalThis, "fetch");
				// What the server sends for each tool call.
				await server.fetch(makeRequest("POST", "last-seen"));
				await write(seedBody(signIn));
				expect((await read()).globalToken).toBe("access-1");
				expect(fetchSpy).not.toHaveBeenCalled();
				fetchSpy.mockRestore();
				expect(mock.alarm).toBe(alarm);
			});
		});

		// Stands in for a cluster that never answers: each request ends only when
		// its own timeout fires.
		it("gives up on a cluster that never answers, keeping the valid token", async () => {
			await seed({ globalTokenExpiresAt: Date.now() + 2 * MIN_MS });
			const timeout = new AbortController();
			const timeoutSpy = vi
				.spyOn(AbortSignal, "timeout")
				.mockReturnValue(timeout.signal);
			const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
				(_url, init) =>
					new Promise((_resolve, reject) => {
						init?.signal?.addEventListener("abort", () =>
							reject(new Error("timed out")),
						);
					}),
			);
			const run = server.alarm();
			await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
			timeout.abort();
			await run;
			expect(mock.store.get("global-token-details")).toMatchObject({
				globalToken: "access-1",
				consecutiveRefreshFailures: 1,
			});
			expect(timeoutSpy).toHaveBeenCalledWith(TOKEN_REQUEST_TIMEOUT_MS);
			expect(mock.alarm).toBe(Date.now() + RETRY_BASE_DELAY_MS);
			fetchSpy.mockRestore();
			timeoutSpy.mockRestore();
		});

		it("stamps the org token's expiry when it is stored", async () => {
			await server.fetch(
				makeRequest("POST", "active-org-id-and-token", {
					activeOrgId: "101",
					activeOrgToken: "org-1",
				}),
			);
			expect(mock.store.get("active-org-token-expires-at")).toBe(
				Date.now() + 24 * HOUR_MS,
			);
		});

		it("does NOT re-mint an org token that is under half its life", async () => {
			await seed();
			await server.fetch(
				makeRequest("POST", "active-org-id-and-token", {
					activeOrgId: "101",
					activeOrgToken: "org-1",
				}),
			);
			backdateOrgMint(HOUR_MS);
			const spy = routeKeepWarm({
				global: new Response(JSON.stringify({ token: "access-2" }), {
					status: 200,
				}),
			});
			await server.alarm();
			const minted = spy.mock.calls.some((c) =>
				String(c[0]).includes("auth/token/fetch"),
			);
			expect(minted).toBe(false);
			expect(mock.store.get("active-org-token")).toBe("org-1");
			spy.mockRestore();
		});

		it("re-mints a young org token that would expire before the new global token", async () => {
			await seed();
			await server.fetch(
				makeRequest("POST", "active-org-id-and-token", {
					activeOrgId: "101",
					activeOrgToken: "org-1",
				}),
			);
			// Switched org 10 h ago; with 24 h tokens the next refresh is almost 24 h away,
			// but this org token only has 14 h left.
			backdateOrgMint(10 * HOUR_MS);
			const spy = routeKeepWarm({
				global: new Response(
					JSON.stringify({
						token: "access-2",
						tokenExpiryDuration: Date.now() + 24 * HOUR_MS,
					}),
					{ status: 200 },
				),
				orgToken: "org-2",
			});
			await server.alarm();
			spy.mockRestore();
			expect(mock.store.get("active-org-token")).toBe("org-2");
		});

		it("does NOT re-mint a young org token on a short-token refresh", async () => {
			await seed();
			await server.fetch(
				makeRequest("POST", "active-org-id-and-token", {
					activeOrgId: "101",
					activeOrgToken: "org-1",
				}),
			);
			backdateOrgMint(10 * HOUR_MS);
			const spy = routeKeepWarm({
				global: new Response(
					JSON.stringify({
						token: "access-2",
						tokenExpiryDuration: Date.now() + TEN_MIN_MS,
					}),
					{ status: 200 },
				),
				orgToken: "org-2",
			});
			await server.alarm();
			spy.mockRestore();
			expect(mock.store.get("active-org-token")).toBe("org-1");
		});

		it.each([
			{ orgStatus: 500, retriesSoon: true },
			{ orgStatus: 401, retriesSoon: true },
			{ orgStatus: 403, retriesSoon: false },
			{ orgStatus: 400, retriesSoon: false },
		])(
			"after a failed org re-mint ($orgStatus), refreshes again soon: $retriesSoon",
			async ({ orgStatus, retriesSoon }) => {
				await seed();
				await server.fetch(
					makeRequest("POST", "active-org-id-and-token", {
						activeOrgId: "101",
						activeOrgToken: "org-1",
					}),
				);
				backdateOrgMint(13 * HOUR_MS);
				const before = Date.now();
				const spy = routeKeepWarm({
					global: new Response(
						JSON.stringify({
							token: "access-2",
							tokenExpiryDuration: before + 24 * HOUR_MS,
						}),
						{ status: 200 },
					),
					orgStatus,
				});
				await server.alarm();
				spy.mockRestore();
				expect(mock.alarm).toBe(
					before + (retriesSoon ? RETRY_MAX_DELAY_MS : 22 * HOUR_MS),
				);
			},
		);

		it("retries a failed org re-mint well before the org token expires (24-hour tokens)", async () => {
			await server.fetch(
				makeRequest("POST", "active-org-id-and-token", {
					activeOrgId: "101",
					activeOrgToken: "org-1",
				}),
			);
			await seed({ globalTokenExpiresAt: Date.now() + 24 * HOUR_MS });
			vi.setSystemTime(mock.alarm as number);
			const spy = routeKeepWarm({
				global: Response.json({
					token: "access-2",
					tokenExpiryDuration: Date.now() + 24 * HOUR_MS,
				}),
				orgStatus: 503,
			});
			await server.alarm();
			for (const [url, init] of spy.mock.calls) {
				expect(init?.signal, String(url)).toBeInstanceOf(AbortSignal);
			}
			spy.mockRestore();
			expect(mock.alarm).toBe(Date.now() + RETRY_MAX_DELAY_MS);
			expect(
				mock.store.get("active-org-token-expires-at") as number,
			).toBeGreaterThan((mock.alarm as number) + HOUR_MS);
		});

		it("keeps the new org's token when the user switches org during the re-mint", async () => {
			await seed();
			await server.fetch(
				makeRequest("POST", "active-org-id-and-token", {
					activeOrgId: "101",
					activeOrgToken: "org-101",
				}),
			);
			backdateOrgMint(13 * HOUR_MS);
			const spy = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(async (input: any) => {
					if (!String(input).includes("auth/token/fetch")) {
						return Response.json({ token: "access-2" });
					}
					// switch_org lands while the cluster is still minting for org 101.
					await server.fetch(
						makeRequest("POST", "active-org-id-and-token", {
							activeOrgId: "202",
							activeOrgToken: "org-202",
						}),
					);
					return Response.json({ data: { token: "org-101-new" } });
				});
			await server.alarm();
			spy.mockRestore();
			expect(mock.store.get("active-org-id")).toBe("202");
			expect(mock.store.get("active-org-token")).toBe("org-202");
		});

		it("re-mints an org token stored before its expiry was recorded", async () => {
			await seed();
			mock.store.set("active-org-id", "101");
			mock.store.set("active-org-token", "org-legacy");
			const spy = routeKeepWarm({
				global: new Response(JSON.stringify({ token: "access-2" }), {
					status: 200,
				}),
				orgToken: "org-2",
			});
			await server.alarm();
			expect(mock.store.get("active-org-token")).toBe("org-2");
			expect(mock.store.get("active-org-token-expires-at")).toBe(
				Date.now() + 24 * HOUR_MS,
			);
			spy.mockRestore();
		});

		describe("metrics", () => {
			// Every recorded metric, read back from what is sent to Grafana.
			let recorded: {
				name: string;
				value: number;
				labels: Record<string, string>;
				buckets?: readonly number[];
			}[];
			let cluster: (url: string) => Response;
			let fetchSpy: ReturnType<typeof vi.spyOn>;

			beforeEach(() => {
				recorded = [];
				cluster = () =>
					Response.json({
						token: "access-2",
						tokenExpiryDuration: Date.now() + TEN_MIN_MS,
					});
				server = createServer(mock, {
					METRICS_SINK_MODE: "grafana",
					GRAFANA_OTLP_ENDPOINT: "https://metrics.test/otlp",
				});
				fetchSpy = vi
					.spyOn(globalThis, "fetch")
					.mockImplementation(async (url, init) => {
						if (!String(url).startsWith("https://metrics.test/")) {
							return cluster(String(url));
						}
						const body = JSON.parse(String(init?.body));
						for (const m of body.resourceMetrics[0].scopeMetrics[0].metrics) {
							for (const point of (m.sum ?? m.histogram).dataPoints) {
								recorded.push({
									name: m.name,
									value: point.asDouble ?? point.sum,
									labels: Object.fromEntries(
										point.attributes.map((a: any) => [
											a.key,
											a.value.stringValue,
										]),
									),
									buckets: point.explicitBounds,
								});
							}
						}
						return new Response();
					});
			});
			afterEach(() => fetchSpy.mockRestore());

			const of = (name: string) => recorded.filter((m) => m.name === name);

			it("records how long before the real expiry the refresh started, and how late the timer was", async () => {
				await seed({ globalTokenExpiresAt: Date.now() + TEN_MIN_MS });
				const scheduledTime = mock.alarm as number;
				vi.setSystemTime(scheduledTime + 1500);
				await server.alarm({ isRetry: false, scheduledTime });

				const labels = { outcome: "success", is_retry: "false" };
				expect(of(METRIC_NAMES.tokenRefreshTotal)).toMatchObject([
					{ value: 1, labels },
				]);
				const [timeToExpiry] = of(METRIC_NAMES.tokenRefreshTimeToExpiryMs);
				expect(timeToExpiry).toMatchObject({
					value: 3 * MIN_MS - 1500,
					labels,
				});
				// The default buckets end at 30 s, which would hide it.
				expect(timeToExpiry.buckets).toContain(3 * MIN_MS);
				expect(of(METRIC_NAMES.tokenRefreshTimerDelayMs)).toMatchObject([
					{ value: 1500, labels: {} },
				]);
				expect(of(METRIC_NAMES.upstreamCallsTotal)).toMatchObject([
					{
						labels: {
							upstream_operation: "refresh_global_token",
							outcome: "success",
						},
					},
				]);
			});

			it("records a failed try with its status, the retry, and the end at expiry once", async () => {
				await seed({ globalTokenExpiresAt: Date.now() + 3 * MIN_MS });
				cluster = () => new Response("no", { status: 401 });
				await server.alarm();
				await runAlarmsUntilStopped();
				expect(of(METRIC_NAMES.tokenRefreshTotal).map((m) => m.labels)).toEqual(
					[
						{
							outcome: "upstream_error",
							is_retry: "false",
							status_class: "4xx",
						},
						{
							outcome: "upstream_error",
							is_retry: "true",
							status_class: "4xx",
						},
						{
							outcome: "upstream_error",
							is_retry: "true",
							status_class: "4xx",
						},
						{
							outcome: "upstream_error",
							is_retry: "true",
							status_class: "4xx",
						},
						{ outcome: "expired", is_retry: "true" },
					],
				);
				expect(
					of(METRIC_NAMES.tokenRefreshTimeToExpiryMs).map((m) => m.value),
				).toEqual([
					3 * MIN_MS,
					2.5 * MIN_MS,
					1.5 * MIN_MS,
					MIN_ALARM_DELAY_MS,
					0,
				]);

				// The timer that is left only checks for the idle cutoff.
				const count = of(METRIC_NAMES.tokenRefreshTotal).length;
				const store = mock.store.get("global-token-details") as object;
				mock.store.set("global-token-details", {
					...store,
					lastSeenAt: mock.alarm,
				});
				vi.setSystemTime(mock.alarm as number);
				await server.alarm();
				expect(of(METRIC_NAMES.tokenRefreshTotal)).toHaveLength(count);
				expectAlarmAtIdleCutoff();
			});

			it("records 0 when the timer only fired after the token had expired", async () => {
				await seed({ globalTokenExpiresAt: Date.now() + 3 * MIN_MS });
				vi.setSystemTime(Date.now() + 4 * MIN_MS);
				await server.alarm();
				expect(of(METRIC_NAMES.tokenRefreshTimeToExpiryMs)).toMatchObject([
					{ value: 0, labels: { outcome: "expired", is_retry: "false" } },
				]);
			});

			it("records a network error, giving up on an unknown expiry, and no time to expiry", async () => {
				await seed();
				cluster = () => {
					throw new TypeError("network down");
				};
				await runAlarmsUntilStopped();
				const outcomes = of(METRIC_NAMES.tokenRefreshTotal).map(
					(m) => m.labels,
				);
				expect(outcomes).toHaveLength(MAX_UNKNOWN_EXPIRY_FAILURES);
				expect(outcomes[0]).toEqual({
					outcome: "upstream_error",
					is_retry: "false",
					status_class: "unknown",
				});
				expect(outcomes.at(-1)).toMatchObject({ outcome: "expired" });
				expect(of(METRIC_NAMES.tokenRefreshTimeToExpiryMs)).toEqual([]);
			});

			it("records the org token's re-mint as its own upstream call", async () => {
				await seed({ globalTokenExpiresAt: Date.now() + 3 * MIN_MS });
				mock.store.set("active-org-id", "101");
				const refreshed = cluster;
				cluster = (url) =>
					url.includes("/auth/token/fetch")
						? new Response("busy", { status: 503 })
						: refreshed(url);
				await server.alarm();
				expect(
					of(METRIC_NAMES.upstreamCallsTotal).map((m) => m.labels),
				).toEqual([
					{ upstream_operation: "refresh_global_token", outcome: "success" },
					{
						upstream_operation: "refresh_org_token",
						outcome: "upstream_error",
					},
				]);
				// The sign-in itself was refreshed.
				expect(of(METRIC_NAMES.tokenRefreshTotal)).toMatchObject([
					{ labels: { outcome: "success" } },
				]);
			});

			it("records a crash of the timer code and rethrows, so the platform runs it again", async () => {
				await seed();
				mock.storage.get.mockRejectedValueOnce(new Error("storage down"));
				await expect(
					server.alarm({ isRetry: true, scheduledTime: Date.now() - 60_000 }),
				).rejects.toThrow("storage down");
				await vi.waitFor(() =>
					expect(of(METRIC_NAMES.tokenRefreshTotal)).toMatchObject([
						{ labels: { outcome: "error", is_retry: "true" } },
					]),
				);
				// A re-run is late by design, so it doesn't count as timer delay.
				expect(of(METRIC_NAMES.tokenRefreshTimerDelayMs)).toEqual([]);
			});

			it("a failing metrics export does not stop the refresh", async () => {
				await seed({ globalTokenExpiresAt: Date.now() + 3 * MIN_MS });
				fetchSpy.mockImplementation(async (url) => {
					if (String(url).startsWith("https://metrics.test/")) {
						throw new Error("metrics down");
					}
					return cluster(String(url));
				});
				await server.alarm();
				expect(mock.store.get("global-token-details")).toMatchObject({
					globalToken: "access-2",
				});
				expectAlarmBefore(Date.now() + TEN_MIN_MS);
			});
		});
	});

	describe("refresh scheduling", () => {
		const now = 1_800_000_000_000;
		const MIN_MS = 60 * 1000;
		const HOUR_MS = 60 * MIN_MS;

		it("refreshes with 30% of the token's life left, between 3 min and 2 h", () => {
			expect(nextRefreshAt(now + 5 * MIN_MS, now)).toBe(now + 2 * MIN_MS);
			expect(nextRefreshAt(now + 10 * MIN_MS, now)).toBe(now + 7 * MIN_MS);
			expect(nextRefreshAt(now + HOUR_MS, now)).toBe(now + 42 * MIN_MS);
			expect(nextRefreshAt(now + 24 * HOUR_MS, now)).toBe(now + 22 * HOUR_MS);
		});

		it("never schedules sooner than the minimum delay, even inside the lead", () => {
			expect(nextRefreshAt(now + MIN_MS, now)).toBe(now + MIN_ALARM_DELAY_MS);
			expect(nextRefreshAt(now - MIN_MS, now)).toBe(now + MIN_ALARM_DELAY_MS);
		});

		it("refreshes soon when the expiry is unknown", () => {
			expect(nextRefreshAt(undefined, now)).toBe(
				now + UNKNOWN_EXPIRY_REFRESH_DELAY_MS,
			);
		});

		it("backs off retries 30 s, 60 s, 120 s... capped at 15 min", () => {
			const far = now + 24 * HOUR_MS;
			expect(retryRefreshAt(1, far, now)).toBe(now + RETRY_BASE_DELAY_MS);
			expect(retryRefreshAt(2, far, now)).toBe(now + 2 * RETRY_BASE_DELAY_MS);
			expect(retryRefreshAt(3, far, now)).toBe(now + 4 * RETRY_BASE_DELAY_MS);
			expect(retryRefreshAt(20, far, now)).toBe(now + RETRY_MAX_DELAY_MS);
		});

		it("retries just before expiry rather than after it", () => {
			const expiresAt = now + 2 * MIN_MS;
			expect(retryRefreshAt(5, expiresAt, now)).toBe(
				expiresAt - MIN_ALARM_DELAY_MS,
			);
			// With too little time left, the floor wins; that alarm then finds the
			// token expired and stops.
			expect(retryRefreshAt(1, now + 5_000, now)).toBe(
				now + MIN_ALARM_DELAY_MS,
			);
		});

		it("reads exp from a JWT and ignores anything else", () => {
			expect(jwtExpiryMs(fakeJwt({ exp: 1_800_000_600 }))).toBe(
				1_800_000_600_000,
			);
			expect(jwtExpiryMs(fakeJwt({ sub: "u" }))).toBeUndefined();
			expect(jwtExpiryMs("opaque-ts-token")).toBeUndefined();
			expect(jwtExpiryMs("a.not-base64-json!.c")).toBeUndefined();
		});
	});
});
