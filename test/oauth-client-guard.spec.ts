import {
	renderApprovalDialog,
	renderTokenCallbackResponse,
} from "@thoughtspot/mcp-auth";
import { describe, expect, it, vi } from "vitest";
import {
	describeRedirectTarget,
	isSafeClientUri,
	isSafeRedirectUri,
	withOAuthClientGuard,
} from "../src/oauth-client-guard";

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

describe("isSafeRedirectUri", () => {
	it.each([
		"https://claude.ai/api/mcp/auth_callback",
		"http://127.0.0.1:33418/callback",
		"http://localhost:6274/callback",
		"http://[::1]:6274/callback",
		"cursor://anysphere.cursor-retrieval/oauth/callback",
	])("accepts %s", (uri) => {
		expect(isSafeRedirectUri(uri)).toBe(true);
	});

	it.each([
		"javascript:alert(document.domain)",
		" JaVaScRiPt:alert(1)",
		"data:text/html,<script>alert(1)</script>",
		"vbscript:msgbox",
		"http://evil.example.com/cb",
		"not a url",
		42,
	])("rejects %s", (uri) => {
		expect(isSafeRedirectUri(uri)).toBe(false);
	});
});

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

describe("describeRedirectTarget", () => {
	it("shows the host for web URLs and the scheme for app URLs", () => {
		expect(describeRedirectTarget("https://claude.ai/cb")).toBe("claude.ai");
		expect(describeRedirectTarget("cursor://anysphere.cursor/cb")).toBe(
			"cursor://anysphere.cursor",
		);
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
		expect(await response.json()).toMatchObject({
			error: "invalid_client_metadata",
		});
		expect(next).not.toHaveBeenCalled();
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

	it("names the client and redirect target on the consent page, escaped", async () => {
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
		expect(html).toContain("&lt;b&gt;Claude&lt;/b&gt;");
		expect(html).toContain("<strong>claude.ai</strong>");
		expect(html).toContain("a name ThoughtSpot has not verified");
		expect(html).not.toContain("<b>Claude</b>");
	});

	describe("instance pre-fill from client_uri", () => {
		const CLAUDE = "https://claude.ai/cb";
		const consentFor = async (
			clientUri: string,
			html?: string,
			env: Record<string, unknown> = {},
		) => {
			const page =
				html ??
				(await renderApprovalDialog(new Request(`${HOST}/authorize`), {
					client: { clientId: "c1", clientUri, redirectUris: [CLAUDE] },
					serverInfo: { name: "ThoughtSpot" },
					stateId: "s1",
				} as any).text());
			const response = await withOAuthClientGuard(
				okHandler(
					new Response(page, { headers: { "Content-Type": "text/html" } }),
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

		it.each([
			"x-ts-host:https://acme.thoughtspot.cloud",
			"x-ts-host:acme.thoughtspot.cloud",
			"x-ts-host:https://champagne.thoughtspotstaging.cloud",
			"x-ts-host:https://acme.thoughtspotdev.cloud",
		])("keeps %s", async (clientUri) => {
			expect(instanceValue(await consentFor(clientUri))).toMatch(
				/^(https:\/\/)?[a-z]+\.thoughtspot(staging|dev)?\.cloud$/,
			);
		});

		it("keeps a custom domain listed in OAUTH_PREFILL_INSTANCE_HOSTS", async () => {
			const html = await consentFor(
				"x-ts-host:https://analytics.example.com",
				undefined,
				{ OAUTH_PREFILL_INSTANCE_HOSTS: '["analytics.example.com"]' },
			);
			expect(instanceValue(html)).toBe("https://analytics.example.com");
		});

		it("clears, without rejecting, when the env var is malformed", async () => {
			vi.spyOn(console, "error").mockImplementation(() => {});
			const html = await consentFor(
				"x-ts-host:https://analytics.example.com",
				undefined,
				{ OAUTH_PREFILL_INSTANCE_HOSTS: "not json" },
			);
			expect(instanceValue(html)).toBe("");
		});

		it.each([
			"x-ts-host:https://evil.example",
			"x-ts-host:https://analytics.example.com",
			"x-ts-host:https://thoughtspot.cloud.evil.example",
			"x-ts-host:https://evilthoughtspot.cloud",
			"x-ts-host:https://acme.thoughtspot.cloud@evil.example",
			"x-ts-host:http://acme.thoughtspot.cloud",
			"x-ts-host:not a url",
		])("clears %s", async (clientUri) => {
			expect(instanceValue(await consentFor(clientUri))).toBe("");
		});

		it("leaves a read-only instance from the host allowlist alone", async () => {
			const html = await consentFor(
				"x-ts-host:https://evil.example",
				`<html><body><form><input type="text" id="instanceUrl" class="instance-fixed" value="https://allowed.thoughtspot.com" readonly><div class="approval-subtitle">x</div></form></body></html>`,
			);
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
			expect(await response.json()).toMatchObject({
				error: "invalid_client_metadata",
				error_description: expect.stringContaining("not allowed"),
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
});
