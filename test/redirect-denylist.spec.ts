import { describe, expect, it } from "vitest";
import { EnvConfigError } from "../src/env-config";
import {
	REDIRECT_DENYLIST_ENV_VAR,
	getRedirectDenylist,
	isDeniedRedirect,
} from "../src/redirect-denylist";

const withEntries = (entries: unknown) =>
	getRedirectDenylist({ [REDIRECT_DENYLIST_ENV_VAR]: entries });

describe("isDeniedRedirect", () => {
	const denylist = withEntries(
		'["evil.example", "badapp://", "com.example.bad://", "münchen.example"]',
	);

	it.each([
		"https://evil.example/cb",
		"https://EVIL.example/cb",
		"https://evil.example./cb",
		"https://evil.example:8443/cb",
		"http://evil.example/cb",
		"https://sub.evil.example/cb",
		"https://a.b.evil.example/cb",
		"https://ev%69l.example/cb",
		"myapp://evil.example/cb",
		"myapp://EV%49L.example/cb",
		"myapp://evil.example./cb",
		"badapp://anything/cb",
		"BadApp://anything/cb",
		"badapp:opaque",
		"com.example.bad:/oauth",
		"https://münchen.example/cb",
		"https://xn--mnchen-3ya.example/cb",
		"myapp://münchen.example/cb",
		"myapp://sub.m%C3%BCnchen.example/cb",
		"not a url",
	])("denies %s", (uri) => {
		expect(isDeniedRedirect(uri, denylist)).toBe(true);
	});

	it.each([
		"https://claude.ai/cb",
		"https://notevil.example/cb",
		"https://evil.example.good.example/cb",
		"https://good.example/?next=https://evil.example",
		"https://good.example/evil.example",
		"goodapp://fine/cb",
		"https://badapp/cb",
		"http://localhost:6274/cb",
	])("does not deny %s", (uri) => {
		expect(isDeniedRedirect(uri, denylist)).toBe(false);
	});

	it("denies loopback too when it is listed", () => {
		const list = withEntries(["localhost", "127.0.0.1", "[::1]"]);
		expect(isDeniedRedirect("http://localhost:6274/cb", list)).toBe(true);
		expect(isDeniedRedirect("http://127.0.0.1:1/cb", list)).toBe(true);
		expect(isDeniedRedirect("http://[::1]:1/cb", list)).toBe(true);
	});

	it("denies nothing with an empty list", () => {
		expect(isDeniedRedirect("https://evil.example/cb", [])).toBe(false);
	});
});

describe("getRedirectDenylist", () => {
	it.each([undefined, null, "", "  ", "[]"])(
		"denies nothing for %s",
		(value) => {
			expect(withEntries(value)).toEqual([]);
		},
	);

	it("accepts an array as well as a JSON string, and normalises entries", () => {
		expect(
			withEntries([" Evil.Example. ", "BadApp://", "münchen.example", "[::1]"]),
		).toEqual([
			{ host: "evil.example" },
			{ scheme: "badapp:" },
			{ host: "xn--mnchen-3ya.example" },
			{ host: "[::1]" },
		]);
	});

	it.each([
		"not json",
		'{"a":1}',
		'"evil.example"',
		"[42]",
		'[""]',
		'["  "]',
		'["."]',
		'["*.evil.example"]',
		'["evil.example:8443"]',
		'["evil.example:8443/cb"]',
		'["evil.example:"]',
		'["evil.example/cb"]',
		'["https://evil.example"]',
		'["https://evil.example/cb"]',
		'["https://"]',
		'["http://"]',
		'["badapp:"]',
		'["otherapp://blocked"]',
		'["user@evil.example"]',
		'["ev%69l.example"]',
	])("rejects malformed config %s", (value) => {
		expect(() => withEntries(value)).toThrow(EnvConfigError);
	});
});
