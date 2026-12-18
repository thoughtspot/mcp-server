import { describe, expect, it } from "vitest";
import {
	REDIRECT_DENYLIST_ENV_VAR,
	RedirectDenylistConfigError,
	getRedirectDenylist,
	isDeniedRedirect,
	isPermittedRedirect,
} from "../src/redirect-denylist";

const withEntries = (entries: unknown) =>
	getRedirectDenylist({ [REDIRECT_DENYLIST_ENV_VAR]: entries });

describe("isPermittedRedirect", () => {
	const empty = getRedirectDenylist({});

	it.each([
		"https://claude.ai/api/mcp/auth_callback",
		"https://chat.customer.example/oauth/callback?x=1",
		"claude://claude.ai/oauth",
		"http://localhost:6274/callback",
		"http://[::1]:33418/",
	])("permits %s when nothing is denied", (uri) => {
		expect(isPermittedRedirect(uri, empty)).toBe(true);
	});

	it.each([
		"https://claude.ai/cb#frag",
		"https://claude.ai/cb#",
		"http://localhost:6274/callback#x",
		"https://user@claude.ai/cb",
		"https://claude.ai:pw@evil.example/cb",
		"not a url",
	])("refuses %s even when nothing is denied", (uri) => {
		expect(isPermittedRedirect(uri, empty)).toBe(false);
	});
});

describe("isDeniedRedirect", () => {
	const denylist = withEntries(
		'["evil.example", "https://bad.example/oauth/callback", "badapp:", "otherapp://blocked"]',
	);

	it.each([
		"https://evil.example/cb",
		"https://EVIL.example/cb",
		"https://evil.example./cb",
		"https://evil.example:8443/cb",
		"http://evil.example/cb",
		"https://sub.evil.example/cb",
		"https://a.b.evil.example/cb",
		"https://good.example@evil.example/cb",
		"https://ev%69l.example/cb",
		"https://bad.example/other/path",
		"https://login.bad.example/",
		"myapp://evil.example/cb",
		"myapp://EV%49L.example/cb",
		"badapp://anything/cb",
		"badapp:opaque",
		"otherapp://blocked/cb",
		"otherapp://x.blocked/cb",
	])("denies %s", (uri) => {
		expect(isDeniedRedirect(uri, denylist)).toBe(true);
		expect(isPermittedRedirect(uri, denylist)).toBe(false);
	});

	it.each([
		"https://claude.ai/cb",
		"https://notevil.example/cb",
		"https://evil.example.good.example/cb",
		"https://good.example/?next=https://evil.example",
		"https://good.example/evil.example",
		"otherapp://fine/cb",
		"https://blocked/cb",
	])("does not deny %s", (uri) => {
		expect(isDeniedRedirect(uri, denylist)).toBe(false);
	});

	it("denies loopback too when it is listed", () => {
		const list = withEntries(["localhost", "127.0.0.1"]);
		expect(isDeniedRedirect("http://localhost:6274/cb", list)).toBe(true);
		expect(isDeniedRedirect("http://127.0.0.1:1/cb", list)).toBe(true);
	});

	it("ignores the port on a host entry", () => {
		const list = withEntries(["evil.example:8443"]);
		expect(isDeniedRedirect("https://evil.example/cb", list)).toBe(true);
	});

	it("denies a URI that does not parse", () => {
		expect(isDeniedRedirect("not a url", [])).toBe(true);
	});
});

describe("getRedirectDenylist", () => {
	it.each([undefined, null, "", "  ", "[]"])(
		"denies nothing for %s",
		(value) => {
			expect(withEntries(value)).toEqual([]);
		},
	);

	it("accepts an array as well as a JSON string", () => {
		expect(withEntries(["evil.example"])).toEqual([
			{ hostname: "evil.example" },
		]);
	});

	it.each([
		"not json",
		'{"a":1}',
		'"evil.example"',
		"[42]",
		'[""]',
		'["  "]',
		'["*.evil.example"]',
		'["https://*.evil.example/cb"]',
		'["evil.example/cb"]',
		'["https://"]',
	])("rejects malformed config %s", (value) => {
		expect(() => withEntries(value)).toThrow(RedirectDenylistConfigError);
	});
});
