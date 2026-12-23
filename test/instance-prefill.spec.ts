import { afterEach, describe, expect, it, vi } from "vitest";
import {
	PREFILL_INSTANCE_HOSTS_ENV_VAR,
	getPrefillInstanceOrigins,
	trustedPrefill,
} from "../src/instance-prefill";

const withHosts = (hosts: unknown) => ({
	[PREFILL_INSTANCE_HOSTS_ENV_VAR]: hosts,
});
const NONE: ReadonlySet<string> = new Set();

afterEach(() => {
	vi.restoreAllMocks();
});

describe("trustedPrefill", () => {
	it.each([
		["https://acme.thoughtspot.cloud", "https://acme.thoughtspot.cloud"],
		["acme.thoughtspot.cloud", "https://acme.thoughtspot.cloud"],
		[" https://ACME.thoughtspot.cloud/ ", "https://acme.thoughtspot.cloud"],
		[
			"https://acme.thoughtspot.cloud/path?x=1",
			"https://acme.thoughtspot.cloud",
		],
		[
			"https://acme.thoughtspotstaging.cloud",
			"https://acme.thoughtspotstaging.cloud",
		],
		["https://acme.thoughtspotdev.cloud", "https://acme.thoughtspotdev.cloud"],
		["https://a.b.thoughtspot.cloud", "https://a.b.thoughtspot.cloud"],
		["https://user@acme.thoughtspot.cloud", "https://acme.thoughtspot.cloud"],
	])("keeps %s as %s", (value, shown) => {
		expect(trustedPrefill(value, NONE)).toBe(shown);
	});

	it.each([
		"",
		"https://evil.example",
		"https://thoughtspot.cloud",
		"https://thoughtspot.cloud.evil.example",
		"https://evilthoughtspot.cloud",
		"https://acme.thoughtspot.cloud@evil.example",
		"https://acme.thoughtspot.cloud:8443",
		"http://acme.thoughtspot.cloud",
		"https://acme.thoughtspot.com",
		"not a url",
	])("clears %s", (value) => {
		expect(trustedPrefill(value, NONE)).toBe("");
	});

	it("keeps a listed origin, exactly", () => {
		const origins = getPrefillInstanceOrigins(
			withHosts('["analytics.example.com", "https://ts.example.org:8443/x"]'),
		);
		expect(trustedPrefill("https://analytics.example.com/", origins)).toBe(
			"https://analytics.example.com",
		);
		expect(trustedPrefill("https://ts.example.org:8443", origins)).toBe(
			"https://ts.example.org:8443",
		);
		for (const value of [
			"https://analytics.example.com:8443",
			"https://eu.analytics.example.com",
			"https://example.com",
			"https://ts.example.org",
		]) {
			expect(trustedPrefill(value, origins)).toBe("");
		}
	});
});

describe("getPrefillInstanceOrigins", () => {
	it("reads a JSON string or a parsed array as origins", () => {
		expect([
			...getPrefillInstanceOrigins(withHosts('["A.Example.com"]')),
		]).toEqual(["https://a.example.com"]);
		expect([
			...getPrefillInstanceOrigins(withHosts(["https://b.example.com:8443"])),
		]).toEqual(["https://b.example.com:8443"]);
		expect(getPrefillInstanceOrigins({}).size).toBe(0);
	});

	it.each(["not json", '{"a.example.com": true}', '"a.example.com"'])(
		"ignores and logs a malformed value %s",
		(raw) => {
			const log = vi.spyOn(console, "error").mockImplementation(() => {});
			expect(getPrefillInstanceOrigins(withHosts(raw)).size).toBe(0);
			expect(log).toHaveBeenCalledOnce();
		},
	);

	it("skips and logs only the bad entries", () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const origins = getPrefillInstanceOrigins(
			withHosts([
				"good.example.com",
				"http://plain.example.com",
				"*.example.com",
				"user@other.example.com",
				"ftp://a.example.com",
				"HTTPS://b.example.com",
				42,
				"",
			]),
		);
		expect([...origins]).toEqual(["https://good.example.com"]);
		expect(log).toHaveBeenCalledTimes(7);
	});
});
