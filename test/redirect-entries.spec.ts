import { describe, expect, it } from "vitest";
import { EnvConfigError } from "../src/env-config";
import {
	matchesRedirectEntry,
	parseRedirectEntry,
} from "../src/redirect-entries";

const OPTIONS = {
	envVar: "TEST_REDIRECTS",
	effect: "allow" as const,
	hostExample: "chat.example",
	schemeExample: "app://",
};

describe("parseRedirectEntry", () => {
	it("parses hosts and app schemes", () => {
		expect(parseRedirectEntry(" Chat.Example. ", OPTIONS)).toEqual({
			host: "chat.example",
		});
		expect(parseRedirectEntry("Cursor://", OPTIONS)).toEqual({
			scheme: "cursor:",
		});
	});

	it("names the list and its effect in errors", () => {
		expect(() => parseRedirectEntry("https://", OPTIONS)).toThrow(
			new EnvConfigError(
				'TEST_REDIRECTS entry "https://" would allow every web redirect; list hosts instead',
			),
		);
		expect(() => parseRedirectEntry("chat.example:443", OPTIONS)).toThrow(
			new EnvConfigError(
				'TEST_REDIRECTS entry "chat.example:443" must be a host such as "chat.example" or an app scheme such as "app://"',
			),
		);
	});
});

describe("matchesRedirectEntry", () => {
	const entries = [{ host: "chat.example" }, { scheme: "cursor:" }];

	it("matches subdomains only when asked", () => {
		const uri = "https://eu.chat.example/cb";
		expect(
			matchesRedirectEntry(uri, entries, { subdomains: true, webOnly: false }),
		).toBe(true);
		expect(
			matchesRedirectEntry(uri, entries, { subdomains: false, webOnly: false }),
		).toBe(false);
	});

	it("matches a host on an app scheme only when not web-only", () => {
		const uri = "myapp://chat.example/cb";
		expect(
			matchesRedirectEntry(uri, entries, { subdomains: false, webOnly: false }),
		).toBe(true);
		expect(
			matchesRedirectEntry(uri, entries, { subdomains: false, webOnly: true }),
		).toBe(false);
	});

	it("matches app schemes and leaves unparsable URIs to the caller", () => {
		const options = { subdomains: false, webOnly: true };
		expect(matchesRedirectEntry("cursor://cb", entries, options)).toBe(true);
		expect(matchesRedirectEntry("not a uri", entries, options)).toBeUndefined();
	});
});
