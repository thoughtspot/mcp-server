import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	MAX_REFRESH_LEAD_MS,
	MIN_ALARM_DELAY_MS,
	MIN_REFRESH_LEAD_MS,
	RETRY_BASE_DELAY_MS,
	RETRY_MAX_DELAY_MS,
	UNKNOWN_EXPIRY_REFRESH_DELAY_MS,
	UserTokenStoreSQLite,
	jwtExpiryMs,
	nextRefreshAt,
	retryRefreshAt,
} from "../../src/servers/user-token-store-server";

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

function createServer(mock: ReturnType<typeof createMockStorage>) {
	const state = {
		storage: mock.storage,
		id: { toString: () => "test-do-id-000000" },
	} as unknown as DurableObjectState;
	return new UserTokenStoreSQLite(state, {} as Env);
}

// Unsigned JWT with the given payload (only the payload is ever read).
function fakeJwt(payload: Record<string, unknown>): string {
	const b64url = (v: unknown) =>
		btoa(JSON.stringify(v))
			.replace(/=+$/, "")
			.replace(/\+/g, "-")
			.replace(/\//g, "_");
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
			const res = await server.fetch(
				makeRequest("DELETE", "global-token-data"),
			);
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
	});

	describe("keep-warm token store", () => {
		const MIN_MS = 60 * 1000;
		const TEN_MIN_MS = 10 * MIN_MS;
		const HOUR_MS = 60 * MIN_MS;
		const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;
		// Tolerance for wall-clock drift between computing and asserting.
		const SLACK_MS = 5_000;

		// The alarm for a token issued just now fires with a third of its life left.
		function expectAlarmWithThirdLeft(expiresAt: number, lifetimeMs: number) {
			const left = expiresAt - (mock.alarm as number);
			expect(left).toBeGreaterThan(lifetimeMs / 3 - SLACK_MS);
			expect(left).toBeLessThanOrEqual(lifetimeMs / 3 + SLACK_MS);
		}

		function seedBody(overrides: Record<string, unknown> = {}) {
			return {
				globalToken: "access-1",
				globalRefreshToken: "refresh-1",
				instanceUrl: "https://ts.cloud",
				...overrides,
			};
		}

		it("seeds a 10-minute token and arms the alarm with a third of its life left", async () => {
			const before = Date.now();
			const res = await server.fetch(
				makeRequest(
					"POST",
					"global-token-data",
					seedBody({ globalTokenExpiresAt: before + TEN_MIN_MS }),
				),
			);
			expect(res.status).toBe(200);
			expectAlarmWithThirdLeft(before + TEN_MIN_MS, TEN_MIN_MS);
		});

		it("seeds a 24-hour token and arms the alarm 2 h before its expiry", async () => {
			const before = Date.now();
			await server.fetch(
				makeRequest(
					"POST",
					"global-token-data",
					seedBody({ globalTokenExpiresAt: before + 24 * HOUR_MS }),
				),
			);
			const delay = (mock.alarm as number) - before;
			expect(delay).toBeGreaterThan(22 * HOUR_MS - SLACK_MS);
			expect(delay).toBeLessThanOrEqual(22 * HOUR_MS + SLACK_MS);
		});

		it("seeds a token with no known expiry and refreshes it in ~5 min to learn it", async () => {
			const before = Date.now();
			await server.fetch(makeRequest("POST", "global-token-data", seedBody()));
			const delay = (mock.alarm as number) - before;
			expect(delay).toBeGreaterThan(UNKNOWN_EXPIRY_REFRESH_DELAY_MS - SLACK_MS);
			expect(delay).toBeLessThanOrEqual(
				UNKNOWN_EXPIRY_REFRESH_DELAY_MS + SLACK_MS,
			);
		});

		it("stamps lastSeenAt on first seed but preserves it on re-seeds", async () => {
			await server.fetch(makeRequest("POST", "global-token-data", seedBody()));
			const after1 = mock.store.get("global-token-details") as {
				lastSeenAt?: number;
			};
			expect(typeof after1.lastSeenAt).toBe("number");
			const first = after1.lastSeenAt;
			await server.fetch(makeRequest("POST", "global-token-data", seedBody()));
			const after2 = mock.store.get("global-token-details") as {
				lastSeenAt?: number;
			};
			expect(after2.lastSeenAt).toBe(first);
		});

		it("refreshes the token and re-arms from the NEW token's expiry", async () => {
			await server.fetch(
				makeRequest(
					"POST",
					"global-token-data",
					seedBody({ globalTokenExpiresAt: Date.now() + 3 * MIN_MS }),
				),
			);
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
			expectAlarmWithThirdLeft(newExpiry, TEN_MIN_MS);
		});

		it("retries with backoff (does NOT stop) when a refresh fails, leaving the old token", async () => {
			await server.fetch(
				makeRequest(
					"POST",
					"global-token-data",
					seedBody({ globalTokenExpiresAt: Date.now() + HOUR_MS }),
				),
			);
			const fetchSpy = vi
				.spyOn(globalThis, "fetch")
				.mockResolvedValue(new Response("nope", { status: 503 }));
			let before = Date.now();
			await server.alarm();
			// Old token kept (reads still work); first retry in ~30 s.
			const stored = mock.store.get("global-token-details") as {
				globalToken: string;
				consecutiveRefreshFailures: number;
			};
			expect(stored.globalToken).toBe("access-1");
			expect(stored.consecutiveRefreshFailures).toBe(1);
			let delay = (mock.alarm as number) - before;
			expect(delay).toBeGreaterThanOrEqual(RETRY_BASE_DELAY_MS - SLACK_MS);
			expect(delay).toBeLessThanOrEqual(RETRY_BASE_DELAY_MS + SLACK_MS);

			// Second failure doubles the delay.
			before = Date.now();
			await server.alarm();
			fetchSpy.mockRestore();
			delay = (mock.alarm as number) - before;
			expect(delay).toBeGreaterThanOrEqual(2 * RETRY_BASE_DELAY_MS - SLACK_MS);
			expect(delay).toBeLessThanOrEqual(2 * RETRY_BASE_DELAY_MS + SLACK_MS);
		});

		it("abandons the session (deletes token + active-org, no re-arm) after 14 idle days", async () => {
			// Seed, then also set active-org state and back-date lastSeenAt past the TTL.
			await server.fetch(makeRequest("POST", "global-token-data", seedBody()));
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
			await server.fetch(makeRequest("POST", "global-token-data", seedBody()));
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
			await server.fetch(makeRequest("POST", "global-token-data", seedBody()));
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
			await server.fetch(makeRequest("POST", "global-token-data", seedBody()));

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
			await server.fetch(makeRequest("POST", "global-token-data", seedBody()));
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
			await server.fetch(
				makeRequest(
					"POST",
					"global-token-data",
					seedBody({ globalTokenExpiresAt: Date.now() + 2 * MIN_MS }),
				),
			);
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
			expectAlarmWithThirdLeft(expSec * 1000, TEN_MIN_MS);
		});

		it("never keeps the OLD token's expiry (that would re-fire the alarm at once)", async () => {
			const oldExpiry = Date.now() + 2 * MIN_MS;
			await server.fetch(
				makeRequest(
					"POST",
					"global-token-data",
					seedBody({ globalTokenExpiresAt: oldExpiry }),
				),
			);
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
			const delay = (mock.alarm as number) - before;
			expect(delay).toBeGreaterThan(UNKNOWN_EXPIRY_REFRESH_DELAY_MS - SLACK_MS);
		});

		it("seeding twice does not stack alarms (idempotent arm)", async () => {
			await server.fetch(makeRequest("POST", "global-token-data", seedBody()));
			mock.storage.setAlarm.mockClear();
			// Re-seed (e.g. a later connect) — alarm already armed, must not re-arm.
			await server.fetch(makeRequest("POST", "global-token-data", seedBody()));
			expect(mock.storage.setAlarm).not.toHaveBeenCalled();
		});

		// Pretend the stored org token was minted this long ago.
		const backdateOrgMint = (ageMs: number) =>
			mock.store.set("active-org-token-minted-at", Date.now() - ageMs);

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
			await server.fetch(makeRequest("POST", "global-token-data", seedBody()));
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
			await server.fetch(makeRequest("POST", "global-token-data", seedBody()));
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
			await server.fetch(makeRequest("POST", "global-token-data", seedBody()));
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
			await server.fetch(makeRequest("POST", "global-token-data", seedBody()));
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
			await server.fetch(makeRequest("POST", "global-token-data", seedBody()));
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
			await server.fetch(
				makeRequest(
					"POST",
					"global-token-data",
					seedBody({ globalTokenExpiresAt: Date.now() - 1000 }),
				),
			);
			const fetchSpy = vi.spyOn(globalThis, "fetch");
			await server.alarm();
			expect(fetchSpy).not.toHaveBeenCalled();
			expectAlarmAtIdleCutoff();
			// Kept for the reconnect path to inspect; it is never sent upstream.
			expect(mock.store.has("global-token-details")).toBe(true);
			fetchSpy.mockRestore();
		});

		it("stops keep-warm when the cluster rejects the refresh (401), keeping the token", async () => {
			await server.fetch(
				makeRequest(
					"POST",
					"global-token-data",
					seedBody({ globalTokenExpiresAt: Date.now() + 2 * MIN_MS }),
				),
			);
			const fetchSpy = vi
				.spyOn(globalThis, "fetch")
				.mockResolvedValue(new Response("revoked", { status: 401 }));
			await server.alarm();
			fetchSpy.mockRestore();
			expectAlarmAtIdleCutoff();
			const stored = mock.store.get("global-token-details") as {
				globalToken: string;
				consecutiveRefreshFailures: number;
			};
			expect(stored.globalToken).toBe("access-1");
			expect(stored.consecutiveRefreshFailures).toBe(1);
		});

		it("still deletes the stored tokens at the idle cutoff after refreshing has stopped", async () => {
			await server.fetch(
				makeRequest(
					"POST",
					"global-token-data",
					seedBody({ globalTokenExpiresAt: Date.now() + 2 * MIN_MS }),
				),
			);
			const fetchSpy = vi
				.spyOn(globalThis, "fetch")
				.mockResolvedValue(new Response("revoked", { status: 401 }));
			await server.alarm();
			fetchSpy.mockRestore();

			vi.useFakeTimers();
			vi.setSystemTime(mock.alarm as number);
			await server.alarm();
			vi.useRealTimers();
			expect(mock.store.has("global-token-details")).toBe(false);
		});

		it("stamps the org token's mint time when it is stored", async () => {
			const before = Date.now();
			await server.fetch(
				makeRequest("POST", "active-org-id-and-token", {
					activeOrgId: "101",
					activeOrgToken: "org-1",
				}),
			);
			expect(
				mock.store.get("active-org-token-minted-at") as number,
			).toBeGreaterThanOrEqual(before);
		});

		it("does NOT re-mint an org token that is under half its life", async () => {
			await server.fetch(makeRequest("POST", "global-token-data", seedBody()));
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
			await server.fetch(makeRequest("POST", "global-token-data", seedBody()));
			await server.fetch(
				makeRequest("POST", "active-org-id-and-token", {
					activeOrgId: "101",
					activeOrgToken: "org-1",
				}),
			);
			// Switched org 10 h ago; with 24 h tokens the next refresh is 22 h away,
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
			await server.fetch(makeRequest("POST", "global-token-data", seedBody()));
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
			{ orgStatus: 403, retriesSoon: false },
		])(
			"after a failed org re-mint ($orgStatus), refreshes again soon: $retriesSoon",
			async ({ orgStatus, retriesSoon }) => {
				await server.fetch(
					makeRequest("POST", "global-token-data", seedBody()),
				);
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
				const delay = (mock.alarm as number) - before;
				const expected = retriesSoon ? RETRY_MAX_DELAY_MS : 22 * HOUR_MS;
				expect(delay).toBeGreaterThan(expected - SLACK_MS);
				expect(delay).toBeLessThanOrEqual(expected + SLACK_MS);
			},
		);

		it("re-mints an org token stored before mint times were recorded", async () => {
			await server.fetch(makeRequest("POST", "global-token-data", seedBody()));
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
			expect(typeof mock.store.get("active-org-token-minted-at")).toBe(
				"number",
			);
			spy.mockRestore();
		});

		describe("on-use refresh (POST /ensure-fresh)", () => {
			const ensureFresh = async (minValidityMs = 2 * MIN_MS) =>
				(await (
					await server.fetch(
						makeRequest("POST", "ensure-fresh", { minValidityMs }),
					)
				).json()) as {
					globalToken: string | null;
					globalTokenExpiresAt: number | null;
					outcome: string;
				};

			const refreshResponse = (expiresAt: number) =>
				new Response(
					JSON.stringify({ token: "access-2", tokenExpiryDuration: expiresAt }),
					{ status: 200 },
				);

			it("returns the stored token without refreshing when enough life is left", async () => {
				const expiresAt = Date.now() + 5 * MIN_MS;
				await server.fetch(
					makeRequest(
						"POST",
						"global-token-data",
						seedBody({ globalTokenExpiresAt: expiresAt }),
					),
				);
				const fetchSpy = vi.spyOn(globalThis, "fetch");
				const res = await ensureFresh();
				expect(fetchSpy).not.toHaveBeenCalled();
				expect(res).toEqual({
					globalToken: "access-1",
					globalTokenExpiresAt: expiresAt,
					outcome: "fresh",
				});
				fetchSpy.mockRestore();
			});

			it("refreshes and returns the new token when less than minValidityMs is left", async () => {
				await server.fetch(
					makeRequest(
						"POST",
						"global-token-data",
						seedBody({ globalTokenExpiresAt: Date.now() + MIN_MS }),
					),
				);
				const newExpiry = Date.now() + TEN_MIN_MS;
				const fetchSpy = vi
					.spyOn(globalThis, "fetch")
					.mockResolvedValue(refreshResponse(newExpiry));
				const res = await ensureFresh();
				fetchSpy.mockRestore();
				expect(res).toEqual({
					globalToken: "access-2",
					globalTokenExpiresAt: newExpiry,
					outcome: "refreshed",
				});
				expectAlarmWithThirdLeft(newExpiry, TEN_MIN_MS);
			});

			it("concurrent tool calls and the alarm share ONE refresh", async () => {
				await server.fetch(
					makeRequest(
						"POST",
						"global-token-data",
						seedBody({ globalTokenExpiresAt: Date.now() + MIN_MS }),
					),
				);
				let release!: (r: Response) => void;
				const pending = new Promise<Response>((resolve) => {
					release = resolve;
				});
				const fetchSpy = vi
					.spyOn(globalThis, "fetch")
					.mockImplementation(() => pending);
				const calls = Promise.all([
					ensureFresh(),
					ensureFresh(),
					server.alarm(),
				]);
				// Let all three reach the in-flight refresh before it completes.
				await new Promise((r) => setTimeout(r, 0));
				release(refreshResponse(Date.now() + TEN_MIN_MS));
				const [a, b] = await calls;
				expect(fetchSpy).toHaveBeenCalledTimes(1);
				expect(a.globalToken).toBe("access-2");
				expect(b.globalToken).toBe("access-2");
				fetchSpy.mockRestore();
			});

			it("a tool call's last-seen ping refreshes a token about to expire", async () => {
				await server.fetch(
					makeRequest(
						"POST",
						"global-token-data",
						seedBody({ globalTokenExpiresAt: Date.now() + MIN_MS }),
					),
				);
				const fetchSpy = vi
					.spyOn(globalThis, "fetch")
					.mockResolvedValue(refreshResponse(Date.now() + TEN_MIN_MS));
				await server.fetch(makeRequest("POST", "last-seen"));
				expect(fetchSpy).toHaveBeenCalledTimes(1);
				// Plenty of life left now, so the next ping leaves it alone.
				await server.fetch(makeRequest("POST", "last-seen"));
				expect(fetchSpy).toHaveBeenCalledTimes(1);
				fetchSpy.mockRestore();
				expect(
					(mock.store.get("global-token-details") as { globalToken: string })
						.globalToken,
				).toBe("access-2");
			});

			it("leaves a token with unknown expiry to the alarm", async () => {
				await server.fetch(
					makeRequest("POST", "global-token-data", seedBody()),
				);
				const fetchSpy = vi.spyOn(globalThis, "fetch");
				const res = await ensureFresh();
				expect(fetchSpy).not.toHaveBeenCalled();
				expect(res.outcome).toBe("fresh");
				fetchSpy.mockRestore();
			});

			it("reports an expired token without calling the cluster", async () => {
				await server.fetch(
					makeRequest(
						"POST",
						"global-token-data",
						seedBody({ globalTokenExpiresAt: Date.now() - 1000 }),
					),
				);
				const fetchSpy = vi.spyOn(globalThis, "fetch");
				const res = await ensureFresh();
				expect(fetchSpy).not.toHaveBeenCalled();
				expect(res.outcome).toBe("expired");
				fetchSpy.mockRestore();
			});

			it("returns the still-valid old token when the refresh fails transiently", async () => {
				await server.fetch(
					makeRequest(
						"POST",
						"global-token-data",
						seedBody({ globalTokenExpiresAt: Date.now() + MIN_MS }),
					),
				);
				const fetchSpy = vi
					.spyOn(globalThis, "fetch")
					.mockResolvedValue(new Response("busy", { status: 503 }));
				const res = await ensureFresh();
				fetchSpy.mockRestore();
				expect(res.globalToken).toBe("access-1");
				expect(res.outcome).toBe("failed");
				expect(mock.alarm).not.toBeNull();
			});

			it("returns absent when no token is stored", async () => {
				const res = await ensureFresh();
				expect(res).toEqual({
					globalToken: null,
					globalTokenExpiresAt: null,
					outcome: "absent",
				});
			});
		});
	});

	describe("refresh scheduling", () => {
		const now = 1_800_000_000_000;
		const MIN_MS = 60 * 1000;
		const HOUR_MS = 60 * MIN_MS;

		it("refreshes a token when a third of its life is left", () => {
			// 10 min -> 3 min 20 s left, 15 min -> 5 min left, 1 h -> 20 min left.
			expect(nextRefreshAt(now + 10 * MIN_MS, now)).toBe(now + 400_000);
			expect(nextRefreshAt(now + 15 * MIN_MS, now)).toBe(now + 10 * MIN_MS);
			expect(nextRefreshAt(now + HOUR_MS, now)).toBe(now + 40 * MIN_MS);
		});

		it("schedules on a whole millisecond", () => {
			expect(Number.isInteger(nextRefreshAt(now + 10 * MIN_MS + 1, now))).toBe(
				true,
			);
		});

		it("refreshes a very short token 3 min before expiry (the minimum lead)", () => {
			expect(nextRefreshAt(now + 6 * MIN_MS, now)).toBe(
				now + 6 * MIN_MS - MIN_REFRESH_LEAD_MS,
			);
		});

		it("refreshes a 24-hour token 2 h before expiry (the maximum lead)", () => {
			expect(nextRefreshAt(now + 24 * HOUR_MS, now)).toBe(
				now + 24 * HOUR_MS - MAX_REFRESH_LEAD_MS,
			);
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
