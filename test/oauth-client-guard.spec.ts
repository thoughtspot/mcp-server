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
				`${HOST}/authorize?client_id=c1&redirect_uri=https%3A%2F%2Fattacker.example%2Fcb`,
			),
			envWithClient({
				clientName: "<b>Claude</b>",
				redirectUris: ["https://attacker.example/cb"],
			}),
			ctx,
		);
		const html = await response.text();
		expect(html).toContain("&lt;b&gt;Claude&lt;/b&gt;");
		expect(html).toContain("<strong>attacker.example</strong>");
		expect(html).not.toContain("<b>Claude</b>");
	});

	it("sends a nonce CSP and frame protection on the consent page", async () => {
		const next = okHandler(
			new Response(
				`<html><body><div class="approval-subtitle">x</div><button class="button-cancel" onclick="window.history.back()">Cancel</button><script>run()</script></body></html>`,
				{ headers: { "Content-Type": "text/html; charset=utf-8" } },
			),
		);
		const response = await withOAuthClientGuard(next)(
			new Request(
				`${HOST}/authorize?client_id=c1&redirect_uri=https%3A%2F%2Fclaude.ai%2Fcb`,
			),
			envWithClient({ redirectUris: ["https://claude.ai/cb"] }),
			ctx,
		);
		const csp = response.headers.get("Content-Security-Policy") ?? "";
		const nonce = csp.match(/script-src 'nonce-([0-9a-f]+)'/)?.[1];
		const html = await response.text();
		expect(nonce).toBeTruthy();
		expect(csp).toContain("frame-ancestors 'none'");
		expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/);
		expect(response.headers.get("X-Frame-Options")).toBe("DENY");
		expect(html).not.toContain("onclick");
		expect(html.match(/<script nonce="([0-9a-f]+)">/g)).toHaveLength(2);
		expect(html).toContain(`<script nonce="${nonce}">run()</script>`);
	});

	it("sends a nonce CSP on the callback page and a new nonce per response", async () => {
		const page = () =>
			new Response(
				`<html><body><script type="application/json" id="oauth-flow">{}</script><script>go()</script></body></html>`,
				{ headers: { "Content-Type": "text/html" } },
			);
		const next = vi.fn(async () => page());
		const guard = withOAuthClientGuard(next);
		const first = await guard(new Request(`${HOST}/callback?state=s`), {}, ctx);
		const second = await guard(
			new Request(`${HOST}/callback?state=s`),
			{},
			ctx,
		);
		const csp = first.headers.get("Content-Security-Policy") ?? "";
		const nonce = csp.match(/'nonce-([0-9a-f]+)'/)?.[1];
		expect(csp).toContain("connect-src 'self' https:");
		expect(csp).toContain("frame-ancestors 'none'");
		const html = await first.text();
		expect(html).toContain(`<script nonce="${nonce}">go()</script>`);
		expect(html).not.toContain("button-cancel");
		expect(second.headers.get("Content-Security-Policy")).not.toBe(csp);
	});

	it("keeps the policy and nonces of an mcp-auth that sends its own CSP", async () => {
		const policy = "default-src 'none'; script-src 'nonce-lib'";
		const next = okHandler(
			new Response(
				`<html><body><script nonce="lib">go()</script><script>evil()</script></body></html>`,
				{
					headers: {
						"Content-Type": "text/html",
						"Content-Security-Policy": policy,
					},
				},
			),
		);
		const response = await withOAuthClientGuard(next)(
			new Request(`${HOST}/callback?state=s`),
			{},
			ctx,
		);
		expect(response.headers.get("Content-Security-Policy")).toBe(
			`${policy}, frame-ancestors 'none'`,
		);
		expect(response.headers.get("X-Frame-Options")).toBe("DENY");
		expect(await response.text()).toContain("<script>evil()</script>");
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
});
