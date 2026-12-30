import {
	renderApprovalDialog,
	renderTokenCallbackResponse,
} from "@thoughtspot/mcp-auth";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withInstanceAllowlist } from "../src/instance-allowlist";
import {
	isSafeClientUri,
	withOAuthClientGuard,
} from "../src/oauth-client-guard";

const span = vi.hoisted(() => ({
	setAttribute: vi.fn(),
	setAttributes: vi.fn(),
}));
vi.mock("../src/metrics/tracing/tracing-utils", () => ({
	getActiveSpan: () => span,
}));

/** Everything the guard put on the span, merged. */
function spanAttributes(): Record<string, unknown> {
	const merged: Record<string, unknown> = {};
	for (const [key, value] of span.setAttribute.mock.calls) {
		merged[key] = value;
	}
	for (const [attributes] of span.setAttributes.mock.calls) {
		Object.assign(merged, attributes);
	}
	return merged;
}

const ctx = {} as ExecutionContext;
const HOST = "https://mcp.example.app";
const CONSENT_HTML = `<html><body><form><input id="instanceUrl" value=""><div class="approval-subtitle">Server will be able to:</div></form></body></html>`;

function envWithClient(client: unknown) {
	return { OAUTH_KV: { get: vi.fn().mockResolvedValue(client) } };
}

function jsonPost(path: string, body: unknown): Request {
	return new Request(`${HOST}${path}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

function okHandler(response?: Response) {
	return vi.fn(async () => response ?? new Response("ok", { status: 200 }));
}

describe("isSafeClientUri", () => {
	it("accepts absent and plain values", () => {
		expect(isSafeClientUri(undefined)).toBe(true);
		expect(isSafeClientUri("x-ts-host:https://a.thoughtspot.cloud")).toBe(true);
	});

	it("rejects values that break out of an HTML attribute", () => {
		expect(isSafeClientUri('x-ts-host:"><img src=x onerror=alert(1)>')).toBe(
			false,
		);
		expect(isSafeClientUri(123)).toBe(false);
	});
});

describe("withOAuthClientGuard", () => {
	it("rejects a registration with a javascript: redirect URI", async () => {
		const next = okHandler();
		const response = await withOAuthClientGuard(next)(
			jsonPost("/register", { redirect_uris: ["javascript:alert(1)"] }),
			{},
			ctx,
		);
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({
			error: "invalid_client_metadata",
			error_description:
				'redirect_uri "javascript:alert(1)" must not use the javascript scheme',
		});
		expect(next).not.toHaveBeenCalled();
	});

	it("rejects a registration with a redirect URI fragment and names it", async () => {
		const response = await withOAuthClientGuard(okHandler())(
			jsonPost("/register", {
				redirect_uris: ["https://claude.ai/cb", "https://claude.ai/cb#x"],
			}),
			{},
			ctx,
		);
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			error_description:
				'redirect_uri "https://claude.ai/cb#x" must not contain a fragment (#)',
		});
	});

	it("rejects redirect_uris that is not an array", async () => {
		const response = await withOAuthClientGuard(okHandler())(
			jsonPost("/register", { redirect_uris: "https://claude.ai/cb" }),
			{},
			ctx,
		);
		expect(response.status).toBe(400);
	});

	it("rejects a registration whose client_uri carries markup", async () => {
		const next = okHandler();
		const response = await withOAuthClientGuard(next)(
			jsonPost("/register", {
				redirect_uris: ["https://claude.ai/cb"],
				client_uri: 'x-ts-host:"><img src=x onerror=alert(1)>',
			}),
			{},
			ctx,
		);
		expect(response.status).toBe(400);
		expect(next).not.toHaveBeenCalled();
	});

	it("passes a valid registration through", async () => {
		const next = okHandler();
		const response = await withOAuthClientGuard(next)(
			jsonPost("/register", { redirect_uris: ["https://claude.ai/cb"] }),
			{},
			ctx,
		);
		expect(response.status).toBe(200);
		expect(next).toHaveBeenCalledOnce();
	});

	it("refuses bodies over 1 MiB with 413", async () => {
		const next = okHandler();
		const response = await withOAuthClientGuard(next)(
			jsonPost("/register", {
				redirect_uris: ["javascript:alert(1)"],
				pad: "x".repeat(1048576),
			}),
			{},
			ctx,
		);
		expect(response.status).toBe(413);
		expect(next).not.toHaveBeenCalled();
	});

	it("counts bytes, not characters, when no Content-Length is sent", async () => {
		const next = okHandler();
		const encoder = new TextEncoder();
		const streamed = new Request(`${HOST}/register`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: new ReadableStream({
				start(controller) {
					controller.enqueue(
						encoder.encode('{"redirect_uris":["javascript:x"],"p":"'),
					);
					controller.enqueue(encoder.encode(`${"é".repeat(600000)}"}`));
					controller.close();
				},
			}),
			duplex: "half",
		} as RequestInit);
		expect(streamed.headers.get("Content-Length")).toBeNull();
		const response = await withOAuthClientGuard(next)(streamed, {}, ctx);
		expect(response.status).toBe(413);
		expect(next).not.toHaveBeenCalled();
	});

	it("checks percent-encoded paths that route to the same handler", async () => {
		const next = okHandler();
		const guard = withOAuthClientGuard(next);
		const authorize = await guard(
			new Request(`${HOST}/%61uthorize?client_id=c1`),
			envWithClient(null),
			ctx,
		);
		expect(authorize.status).toBe(400);
		const register = await guard(
			jsonPost("/%72egister", { redirect_uris: ["javascript:alert(1)"] }),
			{},
			ctx,
		);
		expect(register.status).toBe(400);
		expect(next).not.toHaveBeenCalled();
	});

	it("rejects adding a data: redirect URI to an existing client", async () => {
		const next = okHandler();
		const response = await withOAuthClientGuard(next)(
			jsonPost("/register/abc/redirect-uris", {
				client_secret: "s",
				redirect_uris: ["data:text/html,x"],
			}),
			{},
			ctx,
		);
		expect(response.status).toBe(400);
		expect(next).not.toHaveBeenCalled();
	});

	it("refuses the consent page for a stored client with an unsafe client_uri", async () => {
		const next = okHandler();
		const response = await withOAuthClientGuard(next)(
			new Request(
				`${HOST}/authorize?client_id=c1&redirect_uri=https%3A%2F%2Fclaude.ai%2Fcb`,
			),
			envWithClient({
				clientName: "Evil",
				clientUri: 'x-ts-host:"><script>alert(1)</script>',
				redirectUris: ["https://claude.ai/cb"],
			}),
			ctx,
		);
		expect(response.status).toBe(400);
		expect(next).not.toHaveBeenCalled();
	});

	it.each([
		["no client_id", "redirect_uri=https%3A%2F%2Fclaude.ai%2Fcb", undefined],
		[
			"an unknown client",
			"client_id=c1&redirect_uri=https%3A%2F%2Fclaude.ai%2Fcb",
			null,
		],
		[
			"a missing redirect_uri",
			"client_id=c1",
			{ redirectUris: ["https://claude.ai/cb"] },
		],
		[
			"a redirect_uri the client did not register",
			"client_id=c1&redirect_uri=https%3A%2F%2Fclaude.ai%2Fcb%2F",
			{ redirectUris: ["https://claude.ai/cb"] },
		],
	])("refuses the consent page for %s", async (_case, query, client) => {
		const next = okHandler();
		const response = await withOAuthClientGuard(next)(
			new Request(`${HOST}/authorize?${query}`),
			envWithClient(client),
			ctx,
		);
		expect(response.status).toBe(400);
		expect(next).not.toHaveBeenCalled();
	});

	it("names the redirect target on the consent page, without naming the client", async () => {
		const next = okHandler(
			new Response(CONSENT_HTML, {
				headers: { "Content-Type": "text/html; charset=utf-8" },
			}),
		);
		const response = await withOAuthClientGuard(next)(
			new Request(
				`${HOST}/authorize?client_id=c1&redirect_uri=https%3A%2F%2Fclaude.ai%2Fcb`,
			),
			envWithClient({
				clientName: "<b>Claude</b>",
				redirectUris: ["https://claude.ai/cb"],
			}),
			ctx,
		);
		const html = await response.text();
		expect(html).toContain(
			"You are granting access to <strong>claude.ai</strong>. Continue only if you started this connection.",
		);
		expect(html).not.toContain("not verified");
		expect(html).not.toContain("calls itself");
		expect(html).not.toContain("<b>Claude</b>");
	});

	describe("instance pre-fill from client_uri", () => {
		const CLAUDE = "https://claude.ai/cb";
		const consentFor = async (
			clientUri: string,
			env: Record<string, unknown> = {},
		) => {
			const page = await renderApprovalDialog(
				new Request(`${HOST}/authorize`),
				{
					client: { clientId: "c1", clientUri, redirectUris: [CLAUDE] },
					serverInfo: { name: "ThoughtSpot" },
					stateId: "s1",
				} as any,
			).text();
			// Chained as in index.ts, so the host allowlist renders its own field.
			const response = await withOAuthClientGuard(
				withInstanceAllowlist(
					okHandler(
						new Response(page, { headers: { "Content-Type": "text/html" } }),
					),
				),
			)(
				new Request(
					`${HOST}/authorize?client_id=c1&redirect_uri=${encodeURIComponent(CLAUDE)}`,
				),
				{ ...envWithClient({ clientUri, redirectUris: [CLAUDE] }), ...env },
				ctx,
			);
			expect(response.status).toBe(200);
			return response.text();
		};
		const instanceValue = (html: string) =>
			html.match(/<input[^>]*id="instanceUrl"[^>]*value="([^"]*)"/)?.[1] ??
			html.match(/<input[^>]*value="([^"]*)"[^>]*id="instanceUrl"/)?.[1];

		it("keeps a ThoughtSpot Cloud instance", async () => {
			const html = await consentFor("x-ts-host:acme.thoughtspot.cloud");
			expect(instanceValue(html)).toBe("https://acme.thoughtspot.cloud");
		});

		it("clears any other instance", async () => {
			const html = await consentFor("x-ts-host:https://evil.example");
			expect(instanceValue(html)).toBe("");
		});

		it("keeps an instance listed in OAUTH_PREFILL_INSTANCE_HOSTS", async () => {
			const html = await consentFor("x-ts-host:https://analytics.example.com", {
				OAUTH_PREFILL_INSTANCE_HOSTS: '["analytics.example.com"]',
			});
			expect(instanceValue(html)).toBe("https://analytics.example.com");
		});

		it("leaves a read-only instance from the host allowlist alone", async () => {
			const html = await consentFor("x-ts-host:https://evil.example", {
				INSTANCE_ALLOWLIST_BY_HOST: JSON.stringify({
					"mcp.example.app": ["https://allowed.thoughtspot.com"],
				}),
			});
			expect(html).toMatch(/<input[^>]*id="instanceUrl"[^>]*readonly/);
			expect(instanceValue(html)).toBe("https://allowed.thoughtspot.com");
		});
	});

	// Frame protection is mcp-auth's job since 3.0.2; fail loudly if a
	// dependency change drops it.
	it("relies on mcp-auth for CSP and frame protection on both pages", async () => {
		const consent = renderApprovalDialog(new Request(`${HOST}/authorize`), {
			client: null,
			serverInfo: { name: "s" },
			stateId: "id",
		});
		const callback = await renderTokenCallbackResponse(
			{ state: "id", instanceUrl: "https://ts.example.com" },
			{ fetch: async () => new Response("<html></html>") },
			HOST,
		);
		for (const response of [consent, callback]) {
			const csp = response.headers.get("Content-Security-Policy") ?? "";
			expect(csp).toMatch(/script-src 'nonce-[0-9a-f]+'/);
			expect(csp).toContain("frame-ancestors 'none'");
			expect(response.headers.get("X-Frame-Options")).toBe("DENY");
		}
	});

	it("blocks a store-token response that redirects to javascript:", async () => {
		const next = okHandler(
			new Response(JSON.stringify({ redirectTo: "javascript:alert(1)" }), {
				headers: { "Content-Type": "application/json" },
			}),
		);
		const response = await withOAuthClientGuard(next)(
			jsonPost("/store-token", { token: "t" }),
			{},
			ctx,
		);
		expect(response.status).toBe(400);
	});

	it("keeps a store-token response with a safe redirect", async () => {
		const redirectTo = "https://claude.ai/cb?code=x";
		const next = okHandler(
			new Response(JSON.stringify({ redirectTo }), {
				headers: { "Content-Type": "application/json" },
			}),
		);
		const response = await withOAuthClientGuard(next)(
			jsonPost("/store-token", { token: "t" }),
			{},
			ctx,
		);
		expect(await response.json()).toEqual({ redirectTo });
	});

	describe("redirect deny list", () => {
		const EVIL = "https://evil.example/callback";
		const CLAUDE = "https://claude.ai/api/mcp/auth_callback";
		const DENY = { OAUTH_DENIED_REDIRECT_HOSTS: '["evil.example"]' };
		const authorizeRequest = (uri: string) =>
			new Request(
				`${HOST}/authorize?client_id=c1&redirect_uri=${encodeURIComponent(uri)}`,
			);

		it("registers any safe redirect when nothing is denied", async () => {
			const next = okHandler();
			const response = await withOAuthClientGuard(next)(
				jsonPost("/register", { redirect_uris: [EVIL] }),
				{},
				ctx,
			);
			expect(response.status).toBe(200);
			expect(next).toHaveBeenCalledOnce();
		});

		it("refuses a registration with any denied redirect", async () => {
			const next = okHandler();
			const response = await withOAuthClientGuard(next)(
				jsonPost("/register", {
					client_name: "Some IDE",
					redirect_uris: ["http://localhost:8787/callback", EVIL],
				}),
				DENY,
				ctx,
			);
			expect(response.status).toBe(400);
			expect(await response.json()).toEqual({
				error: "invalid_client_metadata",
				error_description: `redirect_uri "${EVIL}" is not allowed on this server`,
			});
			expect(next).not.toHaveBeenCalled();
		});

		it("refuses a subdomain of a denied host", async () => {
			const next = okHandler();
			const response = await withOAuthClientGuard(next)(
				jsonPost("/register", {
					redirect_uris: ["https://login.evil.example/cb"],
				}),
				DENY,
				ctx,
			);
			expect(response.status).toBe(400);
			expect(next).not.toHaveBeenCalled();
		});

		it("refuses to add a denied redirect to an existing client", async () => {
			const next = okHandler();
			const response = await withOAuthClientGuard(next)(
				jsonPost("/register/abc/redirect-uris", {
					client_secret: "s",
					redirect_uris: [CLAUDE, EVIL],
				}),
				DENY,
				ctx,
			);
			expect(response.status).toBe(400);
			expect(next).not.toHaveBeenCalled();
		});

		it("still lets an existing client remove a denied redirect", async () => {
			const next = okHandler();
			const response = await withOAuthClientGuard(next)(
				jsonPost("/register/abc/redirect-uris", {
					client_secret: "s",
					redirect_uris_remove: [EVIL],
				}),
				DENY,
				ctx,
			);
			expect(response.status).toBe(200);
		});

		it("refuses the consent page for a client stored before its host was denied", async () => {
			const next = okHandler();
			const response = await withOAuthClientGuard(next)(
				authorizeRequest(EVIL),
				{ ...envWithClient({ redirectUris: [EVIL] }), ...DENY },
				ctx,
			);
			expect(response.status).toBe(400);
			expect(await response.text()).toContain("not allowed");
			expect(next).not.toHaveBeenCalled();
		});

		it("shows the consent page for a redirect that is not denied", async () => {
			const next = okHandler();
			const response = await withOAuthClientGuard(next)(
				authorizeRequest(CLAUDE),
				{ ...envWithClient({ redirectUris: [CLAUDE] }), ...DENY },
				ctx,
			);
			expect(response.status).toBe(200);
			expect(next).toHaveBeenCalledOnce();
		});

		it("withholds the code when the redirect is denied", async () => {
			const response = await withOAuthClientGuard(
				okHandler(Response.json({ redirectTo: `${EVIL}?code=secret` })),
			)(jsonPost("/store-token", { token: "t" }), DENY, ctx);
			expect(response.status).toBe(400);
			expect(await response.text()).not.toContain("secret");
		});

		it("withholds the code for a redirect with a fragment", async () => {
			const response = await withOAuthClientGuard(
				okHandler(Response.json({ redirectTo: `${CLAUDE}?code=secret#x` })),
			)(jsonPost("/store-token", { token: "t" }), {}, ctx);
			expect(response.status).toBe(400);
			expect(await response.text()).not.toContain("secret");
		});

		it("says when the code goes to an application on this computer", async () => {
			const uri = "http://localhost:6274/callback";
			const response = await withOAuthClientGuard(
				okHandler(
					new Response(CONSENT_HTML, {
						headers: { "Content-Type": "text/html" },
					}),
				),
			)(authorizeRequest(uri), envWithClient({ redirectUris: [uri] }), ctx);
			expect(await response.text()).toContain(
				"an application on this computer (<strong>localhost:6274</strong>)",
			);
		});

		it("fails closed on malformed config, for OAuth steps only", async () => {
			const env = { OAUTH_DENIED_REDIRECT_HOSTS: "not json" };
			const next = okHandler();
			const guard = withOAuthClientGuard(next);
			const register = await guard(
				jsonPost("/register", { redirect_uris: [CLAUDE] }),
				env,
				ctx,
			);
			expect(register.status).toBe(500);
			expect(next).not.toHaveBeenCalled();
			const mcp = await guard(jsonPost("/mcp", {}), env, ctx);
			expect(mcp.status).toBe(200);
		});
	});

	describe("redirect allowlist at the consent form submit", () => {
		const INSTANCE = "https://acme.thoughtspot.cloud";
		const CUSTOM = "https://chat.acme.com/oauth/callback";
		const CLAUDE = "https://claude.ai/api/mcp/auth_callback";
		const GENERIC_REFUSAL =
			"This application can't sign in to the Spotter MCP Server. Contact your ThoughtSpot administrator.";
		const ENFORCE = {
			OAUTH_REDIRECT_ALLOWLIST_MODE: "enforce",
			OAUTH_DEFAULT_ALLOWED_REDIRECTS: '["claude.ai", "localhost"]',
		};
		const WARN = { ...ENFORCE, OAUTH_REDIRECT_ALLOWLIST_MODE: "warn" };
		const submit = (
			fields: Record<string, string> = { state: "s1", instanceUrl: INSTANCE },
		) =>
			new Request(`${HOST}/authorize`, {
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams(fields),
			});

		function envWithLogin(
			config: Record<string, string>,
			state: unknown = { oauthReqInfo: { redirectUri: CUSTOM } },
		) {
			const get = vi.fn(async (key: string) =>
				key === "mcp_auth_state:s1" ? state : null,
			);
			return { ...config, OAUTH_KV: { get } };
		}

		function stubInstance(response: Response | (() => Response)) {
			const fetchMock = vi.fn(async () =>
				typeof response === "function" ? response() : response,
			);
			vi.stubGlobal("fetch", fetchMock);
			return fetchMock;
		}

		beforeEach(() => {
			span.setAttribute.mockClear();
			span.setAttributes.mockClear();
		});

		afterEach(() => {
			vi.unstubAllGlobals();
			vi.restoreAllMocks();
		});

		// Stands in for mcp-auth: reads the form, then sends the user to sign in.
		function signInHandler() {
			return vi.fn(async (request: Request) => {
				const form = await request.formData();
				return new Response(null, {
					status: 302,
					headers: { Location: `${form.get("instanceUrl")}/saml/login` },
				});
			});
		}

		it("does nothing when the mode is off", async () => {
			const fetchMock = stubInstance(Response.json({ allowed: false }));
			const next = signInHandler();
			const response = await withOAuthClientGuard(next)(
				submit(),
				envWithLogin({}),
				ctx,
			);
			expect(response.status).toBe(302);
			expect(fetchMock).not.toHaveBeenCalled();
		});

		it("sends the user to sign in when the instance allows the redirect", async () => {
			const fetchMock = stubInstance(Response.json({ allowed: true }));
			const next = signInHandler();
			const response = await withOAuthClientGuard(next)(
				submit(),
				envWithLogin(ENFORCE),
				ctx,
			);
			expect(response.status).toBe(302);
			expect(response.headers.get("Location")).toBe(`${INSTANCE}/saml/login`);
			expect(next).toHaveBeenCalledOnce();
			const [url, init] = fetchMock.mock.calls[0] as unknown as [
				string,
				RequestInit,
			];
			expect(url).toBe(
				`${INSTANCE}/callosum/v1/system/config/mcp/redirect/validate`,
			);
			expect(new Headers(init.headers).has("Authorization")).toBe(false);
			expect(String(init.body)).toBe(
				new URLSearchParams({ redirect_uri: CUSTOM }).toString(),
			);
		});

		it("refuses before sign-in when the instance does not allow it", async () => {
			stubInstance(Response.json({ allowed: false }));
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			const next = signInHandler();
			const response = await withOAuthClientGuard(next)(
				submit(),
				envWithLogin(ENFORCE),
				ctx,
			);
			expect(response.status).toBe(403);
			expect(next).not.toHaveBeenCalled();
			expect(response.headers.get("Content-Type")).toContain("text/plain");
			expect(await response.text()).toBe(GENERIC_REFUSAL);
			expect(warn).toHaveBeenCalledWith(
				expect.stringContaining(
					"chat.acme.com for instance acme.thoughtspot.cloud",
				),
			);
		});

		it.each([
			[404, "unsupported"],
			[401, "unsupported"],
			[500, "error"],
		])("refuses when the instance answers %i", async (status, answer) => {
			stubInstance(new Response("", { status }));
			vi.spyOn(console, "warn").mockImplementation(() => {});
			const next = signInHandler();
			const response = await withOAuthClientGuard(next)(
				submit(),
				envWithLogin(ENFORCE),
				ctx,
			);
			expect(response.status).toBe(403);
			expect(next).not.toHaveBeenCalled();
			expect(await response.text()).toBe(GENERIC_REFUSAL);
			expect(spanAttributes()).toMatchObject({
				"oauth.redirect_allowlist.decision": "not_allowed",
				"oauth.redirect_allowlist.instance_answer": answer,
			});
		});

		it("gives an app that is not on the web the same message", async () => {
			stubInstance(Response.json({ allowed: false }));
			vi.spyOn(console, "warn").mockImplementation(() => {});
			const response = await withOAuthClientGuard(signInHandler())(
				submit(),
				envWithLogin(ENFORCE, { oauthReqInfo: { redirectUri: "myapp://cb" } }),
				ctx,
			);
			expect(response.status).toBe(403);
			expect(await response.text()).toBe(GENERIC_REFUSAL);
		});

		it("lets a default redirect through without asking the instance", async () => {
			const fetchMock = stubInstance(Response.json({ allowed: false }));
			for (const redirectUri of [CLAUDE, "http://localhost:6274/callback"]) {
				const next = signInHandler();
				const response = await withOAuthClientGuard(next)(
					submit(),
					envWithLogin(ENFORCE, { oauthReqInfo: { redirectUri } }),
					ctx,
				);
				expect(response.status).toBe(302);
				expect(next).toHaveBeenCalledOnce();
			}
			expect(fetchMock).not.toHaveBeenCalled();
		});

		it("only logs in warn mode", async () => {
			stubInstance(Response.json({ allowed: false }));
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			const next = signInHandler();
			const response = await withOAuthClientGuard(next)(
				submit(),
				envWithLogin(WARN),
				ctx,
			);
			expect(response.status).toBe(302);
			expect(next).toHaveBeenCalledOnce();
			expect(warn).toHaveBeenCalledWith(
				expect.stringContaining(
					"not on the allowlist (warn, instance answer: denied)",
				),
			);
		});

		it("asks the instance as mcp-auth will store it", async () => {
			const fetchMock = stubInstance(Response.json({ allowed: true }));
			await withOAuthClientGuard(signInHandler())(
				submit({ state: "s1", instanceUrl: " ACME.thoughtspot.cloud/home " }),
				envWithLogin(ENFORCE),
				ctx,
			);
			expect(fetchMock.mock.calls[0]?.[0]).toBe(
				`${INSTANCE}/callosum/v1/system/config/mcp/redirect/validate`,
			);
		});

		it("leaves submissions mcp-auth rejects anyway to mcp-auth", async () => {
			const fetchMock = stubInstance(Response.json({ allowed: false }));
			const next = vi.fn(async () => new Response("rejected", { status: 400 }));
			const guard = withOAuthClientGuard(next);
			for (const request of [
				submit({ instanceUrl: INSTANCE }),
				submit({ state: "s1" }),
				submit({ state: "s1", instanceUrl: "http://acme.thoughtspot.cloud" }),
				new Request(`${HOST}/authorize`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: "{}",
				}),
			]) {
				const response = await guard(request, envWithLogin(ENFORCE), ctx);
				expect(response.status).toBe(400);
			}
			expect(next).toHaveBeenCalledTimes(4);
			expect(fetchMock).not.toHaveBeenCalled();
		});

		const STATE_NOT_LOADED =
			"This sign-in link has expired or was opened in a different browser. Restart the connection from your MCP client.";

		it.each([
			["is missing or expired", () => envWithLogin(ENFORCE)],
			[
				"can't be read from KV",
				() => ({
					...ENFORCE,
					OAUTH_KV: {
						get: vi.fn(async () => {
							throw new Error("KV unavailable");
						}),
					},
				}),
			],
			["has no KV to read from", () => ({ ...ENFORCE })],
		])("refuses when enforcing and the login state %s", async (_name, env) => {
			const fetchMock = stubInstance(Response.json({ allowed: true }));
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			const next = signInHandler();
			const response = await withOAuthClientGuard(next)(
				submit({ state: "expired", instanceUrl: INSTANCE }),
				env(),
				ctx,
			);
			expect(response.status).toBe(403);
			expect(await response.text()).toBe(STATE_NOT_LOADED);
			expect(next).not.toHaveBeenCalled();
			expect(fetchMock).not.toHaveBeenCalled();
			expect(warn).toHaveBeenCalledWith(
				"OAuth redirect allowlist: login state not loaded (enforce)",
			);
			expect(spanAttributes()).toMatchObject({
				"oauth.redirect_allowlist.decision": "state_not_loaded",
				"oauth.redirect_allowlist.blocked": true,
			});
		});

		it("only logs a login state it can't load in warn mode", async () => {
			vi.spyOn(console, "warn").mockImplementation(() => {});
			const next = signInHandler();
			const response = await withOAuthClientGuard(next)(
				submit({ state: "expired", instanceUrl: INSTANCE }),
				envWithLogin(WARN),
				ctx,
			);
			expect(response.status).toBe(302);
			expect(next).toHaveBeenCalledOnce();
			expect(spanAttributes()).toMatchObject({
				"oauth.redirect_allowlist.decision": "state_not_loaded",
				"oauth.redirect_allowlist.blocked": false,
			});
		});

		it("refuses a login state it cannot read when enforcing", async () => {
			vi.spyOn(console, "warn").mockImplementation(() => {});
			const next = signInHandler();
			const response = await withOAuthClientGuard(next)(
				submit(),
				envWithLogin(ENFORCE, { request: { redirectUri: CUSTOM } }),
				ctx,
			);
			expect(response.status).toBe(403);
			expect(await response.text()).toBe(GENERIC_REFUSAL);
			expect(next).not.toHaveBeenCalled();
		});

		it("no longer checks the allowlist at store-token", async () => {
			const fetchMock = stubInstance(Response.json({ allowed: false }));
			const next = okHandler(
				Response.json({ redirectTo: `${CUSTOM}?code=secret` }),
			);
			const response = await withOAuthClientGuard(next)(
				jsonPost("/store-token", {
					token: { data: { token: "user-token" } },
					state: "s1",
				}),
				envWithLogin(ENFORCE),
				ctx,
			);
			expect(response.status).toBe(200);
			expect(fetchMock).not.toHaveBeenCalled();
		});

		it("fails closed on a malformed mode or default list", async () => {
			vi.spyOn(console, "error").mockImplementation(() => {});
			for (const config of [
				{ OAUTH_REDIRECT_ALLOWLIST_MODE: "block" },
				{ ...ENFORCE, OAUTH_DEFAULT_ALLOWED_REDIRECTS: "not json" },
			]) {
				const next = signInHandler();
				const response = await withOAuthClientGuard(next)(
					submit(),
					envWithLogin(config),
					ctx,
				);
				expect(response.status).toBe(500);
				expect(next).not.toHaveBeenCalled();
			}
		});

		it("traces the redirect and the decision on the request's span", async () => {
			stubInstance(Response.json({ allowed: false }));
			vi.spyOn(console, "warn").mockImplementation(() => {});
			await withOAuthClientGuard(signInHandler())(
				submit(),
				envWithLogin(ENFORCE, {
					oauthReqInfo: { redirectUri: `${CUSTOM}?tenant=1` },
				}),
				ctx,
			);
			expect(spanAttributes()).toEqual({
				"oauth.redirect_allowlist.mode": "enforce",
				"oauth.redirect_host": "chat.acme.com",
				"oauth.redirect_uri": CUSTOM,
				"oauth.instance_host": "acme.thoughtspot.cloud",
				"oauth.redirect_allowlist.decision": "not_allowed",
				"oauth.redirect_allowlist.blocked": true,
				"oauth.redirect_allowlist.instance_answer": "denied",
			});
		});

		it("traces default and instance-allowed redirects as not blocked", async () => {
			stubInstance(() => Response.json({ allowed: true }));
			for (const [redirectUri, decision] of [
				[CLAUDE, "default"],
				[CUSTOM, "instance_allowed"],
			]) {
				span.setAttributes.mockClear();
				await withOAuthClientGuard(signInHandler())(
					submit(),
					envWithLogin(WARN, { oauthReqInfo: { redirectUri } }),
					ctx,
				);
				expect(spanAttributes()).toMatchObject({
					"oauth.redirect_uri": redirectUri,
					"oauth.redirect_allowlist.decision": decision,
					"oauth.redirect_allowlist.blocked": false,
				});
				expect(
					spanAttributes()["oauth.redirect_allowlist.instance_answer"],
				).toBe(decision === "default" ? undefined : "allowed");
			}
		});

		it("traces the minted redirect without its code at store-token", async () => {
			await withOAuthClientGuard(
				okHandler(Response.json({ redirectTo: `${CUSTOM}?code=secret` })),
			)(
				jsonPost("/store-token", {
					token: { data: { token: "user-token" } },
					state: "s1",
				}),
				envWithLogin({}),
				ctx,
			);
			expect(spanAttributes()).toEqual({
				"oauth.redirect_host": "chat.acme.com",
				"oauth.redirect_uri": CUSTOM,
			});
		});

		it("traces an unreadable login state", async () => {
			vi.spyOn(console, "warn").mockImplementation(() => {});
			await withOAuthClientGuard(signInHandler())(
				submit(),
				envWithLogin(WARN, { request: {} }),
				ctx,
			);
			expect(spanAttributes()).toMatchObject({
				"oauth.redirect_allowlist.decision": "unreadable_state",
				"oauth.redirect_allowlist.blocked": false,
			});
		});
	});
});
