import { describe, expect, it } from "vitest";
import {
	describeRedirectTarget,
	isLoopbackRedirect,
	isSafeRedirectUri,
	redirectUriProblem,
} from "../src/redirect-uri";

describe("isSafeRedirectUri", () => {
	it.each([
		"https://claude.ai/api/mcp/auth_callback",
		"https://claude.ai/cb?state=1",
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
		"https://claude.ai/cb#frag",
		"https://claude.ai/cb#",
		"http://localhost:6274/callback#x",
		"https://user@claude.ai/cb",
		"https://claude.ai:pw@evil.example/cb",
		"not a url",
		42,
	])("rejects %s", (uri) => {
		expect(isSafeRedirectUri(uri)).toBe(false);
	});
});

describe("redirectUriProblem", () => {
	it.each([
		[42, "must be a string"],
		["https://claude.ai/cb#", "must not contain a fragment (#)"],
		["not a url", "is not a valid URL"],
		["https://a@claude.ai/cb", "must not contain credentials"],
		[
			"http://claude.ai/cb",
			"may use http only on localhost, 127.0.0.1 or [::1]",
		],
		["data:text/html,x", "must not use the data scheme"],
	])("explains why %s is refused", (uri, problem) => {
		expect(redirectUriProblem(uri)).toBe(problem);
	});
});

describe("isLoopbackRedirect", () => {
	it("recognises web URLs on loopback hosts only", () => {
		expect(isLoopbackRedirect("http://[::1]:1/cb")).toBe(true);
		expect(isLoopbackRedirect("https://localhost/cb")).toBe(true);
		expect(isLoopbackRedirect("myapp://localhost/cb")).toBe(false);
		expect(isLoopbackRedirect("https://localhost.evil.example/cb")).toBe(false);
	});
});

describe("describeRedirectTarget", () => {
	it("shows the host for web URLs and the scheme for app URLs", () => {
		expect(describeRedirectTarget("https://claude.ai/cb")).toBe("claude.ai");
		expect(describeRedirectTarget("cursor://anysphere.cursor/cb")).toBe(
			"cursor://anysphere.cursor",
		);
		expect(describeRedirectTarget("myapp:done")).toBe("myapp:");
	});
});
