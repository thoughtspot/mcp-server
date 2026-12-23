import { describe, expect, it, vi } from "vitest";
import { withFrameProtection } from "../src/frame-protection";

const ctx = {} as ExecutionContext;
const HOST = "https://mcp.example.app";

async function call(path: string, response: Response, method = "GET") {
	const next = vi.fn(async () => response);
	return withFrameProtection(next)(
		new Request(`${HOST}${path}`, { method }),
		{},
		ctx,
	);
}

describe("withFrameProtection", () => {
	it("frame-protects error responses on /authorize and /callback", async () => {
		for (const path of ["/authorize", "/callback?state=s"]) {
			const response = await call(
				path,
				new Response("Invalid OAuth request", { status: 400 }),
			);
			expect(response.status).toBe(400);
			expect(response.headers.get("Content-Security-Policy")).toBe(
				"frame-ancestors 'none'",
			);
			expect(response.headers.get("X-Frame-Options")).toBe("DENY");
			expect(await response.text()).toBe("Invalid OAuth request");
		}
	});

	it("keeps the page's own CSP and adds frame-ancestors as a second policy", async () => {
		const policy = "default-src 'none'; script-src 'nonce-abc'";
		const response = await call(
			"/authorize",
			new Response("<html></html>", {
				headers: {
					"Content-Type": "text/html",
					"Content-Security-Policy": policy,
				},
			}),
		);
		expect(response.headers.get("Content-Security-Policy")).toBe(
			`${policy}, frame-ancestors 'none'`,
		);
	});

	it("handles responses with immutable headers", async () => {
		const response = await call(
			"/callback",
			Response.redirect("https://example.com/", 302),
		);
		expect(response.status).toBe(302);
		expect(response.headers.get("X-Frame-Options")).toBe("DENY");
	});

	it("matches percent-encoded paths that route to the same handler", async () => {
		const response = await call("/%61uthorize", new Response("ok"));
		expect(response.headers.get("X-Frame-Options")).toBe("DENY");
	});

	it("leaves other routes and methods alone", async () => {
		const other = await call("/token", new Response("ok"));
		const post = await call("/authorize", new Response("ok"), "POST");
		for (const response of [other, post]) {
			expect(response.headers.has("Content-Security-Policy")).toBe(false);
			expect(response.headers.has("X-Frame-Options")).toBe(false);
		}
	});
});
