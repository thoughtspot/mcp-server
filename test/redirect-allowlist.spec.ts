import { describe, expect, it } from "vitest";
import {
	REDIRECT_ALLOWLIST_ENV_VAR,
	RedirectAllowlistConfigError,
	getRedirectAllowlist,
	isApprovedRedirect,
} from "../src/redirect-allowlist";

const withEntries = (entries: unknown) =>
	getRedirectAllowlist({ [REDIRECT_ALLOWLIST_ENV_VAR]: entries });

describe("isApprovedRedirect", () => {
	const allowlist = getRedirectAllowlist({});

	it.each([
		"https://claude.ai/api/mcp/auth_callback",
		"https://CLAUDE.ai/cb",
		"https://claude.ai:443/cb",
		"claude://claude.ai/oauth",
		"https://agent.thoughtspot.app/callback",
		"http://localhost:6274/callback",
		"https://localhost/callback",
		"http://127.0.0.1:33418/",
		"http://[::1]:33418/",
	])("approves %s", (uri) => {
		expect(isApprovedRedirect(uri, allowlist)).toBe(true);
	});

	it.each([
		"https://evil.example/cb",
		"https://claude.ai.evil.example/cb",
		"https://sub.claude.ai/cb",
		"https://evilclaude.ai/cb",
		"https://claude.ai@evil.example/cb",
		"https://user@claude.ai/cb",
		"https://claude.ai:8443/cb",
		"https://claude.ai./cb",
		"http://claude.ai/cb",
		"https://evil.example/?next=https://claude.ai",
		"https://evil.example\\@claude.ai/cb",
		"https://localhost.evil.example/cb",
		"ftp://localhost/cb",
		"claude://evil/cb",
		"unknownapp://claude.ai/cb",
		"https://claude.ai/cb#frag",
		"https://claude.ai/cb#",
		"http://localhost:6274/callback#x",
	])("refuses %s", (uri) => {
		expect(isApprovedRedirect(uri, allowlist)).toBe(false);
	});

	it("limits a full callback URL to its exact path", () => {
		const list = withEntries('["https://bot.example.com/oauth/callback"]');
		expect(
			isApprovedRedirect("https://bot.example.com/oauth/callback?x=1", list),
		).toBe(true);
		expect(isApprovedRedirect("https://bot.example.com/other", list)).toBe(
			false,
		);
		expect(
			isApprovedRedirect(
				"https://bot.example.com/oauth/callback/../../other",
				list,
			),
		).toBe(false);
	});

	it("supports ports and app destinations", () => {
		const list = withEntries(["dev.example.com:8443", "myapp://oauth"]);
		expect(isApprovedRedirect("https://dev.example.com:8443/cb", list)).toBe(
			true,
		);
		expect(isApprovedRedirect("https://dev.example.com/cb", list)).toBe(false);
		expect(isApprovedRedirect("myapp://oauth/done", list)).toBe(true);
	});
});

describe("getRedirectAllowlist", () => {
	it("keeps the defaults when entries are added, or the value is empty", () => {
		for (const value of [undefined, "", "  ", "[]", '["a.example.com"]']) {
			expect(
				isApprovedRedirect("https://claude.ai/cb", withEntries(value)),
			).toBe(true);
		}
	});

	it.each([
		"not json",
		'{"a":1}',
		'"claude.ai"',
		"[42]",
		'[""]',
		'["*.example.com"]',
		'["https://*.example.com/cb"]',
		'["http://a.example.com"]',
		'["https://u@a.example.com"]',
		'["https://a.example.com/cb?x=1"]',
		'["javascript:alert(1)"]',
		'["myapp:"]',
	])("rejects malformed config %s", (value) => {
		expect(() => withEntries(value)).toThrow(RedirectAllowlistConfigError);
	});
});
