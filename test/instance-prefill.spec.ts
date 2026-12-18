import { afterEach, describe, expect, it, vi } from "vitest";
import {
	PREFILL_INSTANCE_HOSTS_ENV_VAR,
	getPrefillInstanceHosts,
	isTrustedInstancePrefill,
} from "../src/instance-prefill";

const withHosts = (hosts: unknown) => ({
	[PREFILL_INSTANCE_HOSTS_ENV_VAR]: hosts,
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("isTrustedInstancePrefill", () => {
	it.each([
		undefined,
		"https://client.example",
		"x-ts-host:https://acme.thoughtspot.cloud",
		"x-ts-host:acme.thoughtspot.cloud",
		"x-ts-host: https://ACME.thoughtspot.cloud/ ",
		"x-ts-host:https://acme.thoughtspotstaging.cloud",
		"x-ts-host:https://acme.thoughtspotdev.cloud",
		"x-ts-host:https://a.b.thoughtspot.cloud",
	])("trusts %s", (clientUri) => {
		expect(isTrustedInstancePrefill(clientUri, {})).toBe(true);
	});

	it.each([
		"x-ts-host:https://evil.example",
		"x-ts-host:https://thoughtspot.cloud",
		"x-ts-host:https://thoughtspot.cloud.evil.example",
		"x-ts-host:https://evilthoughtspot.cloud",
		"x-ts-host:https://acme.thoughtspot.cloud@evil.example",
		"x-ts-host:https://user@acme.thoughtspot.cloud",
		"x-ts-host:http://acme.thoughtspot.cloud",
		"x-ts-host:https://acme.thoughtspot.com",
		"x-ts-host:not a url",
		"x-ts-host:",
	])("does not trust %s", (clientUri) => {
		expect(isTrustedInstancePrefill(clientUri, {})).toBe(false);
	});

	it("trusts a custom domain listed in the env var, exactly", () => {
		const env = withHosts('["analytics.example.com"]');
		expect(
			isTrustedInstancePrefill("x-ts-host:https://analytics.example.com", env),
		).toBe(true);
		expect(
			isTrustedInstancePrefill(
				"x-ts-host:https://eu.analytics.example.com",
				env,
			),
		).toBe(false);
		expect(isTrustedInstancePrefill("x-ts-host:https://example.com", env)).toBe(
			false,
		);
	});
});

describe("getPrefillInstanceHosts", () => {
	it("reads a JSON string or a parsed array, normalising case", () => {
		expect([
			...getPrefillInstanceHosts(withHosts('["A.Example.com"]')),
		]).toEqual(["a.example.com"]);
		expect([...getPrefillInstanceHosts(withHosts(["b.example.com"]))]).toEqual([
			"b.example.com",
		]);
		expect(getPrefillInstanceHosts({}).size).toBe(0);
	});

	it.each([
		"not json",
		'{"a.example.com": true}',
		'["https://a.example.com"]',
		'["*.example.com"]',
		'["a.example.com:8443"]',
		"[42]",
	])("ignores and logs a malformed value %s", (raw) => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		expect(getPrefillInstanceHosts(withHosts(raw)).size).toBe(0);
		expect(log).toHaveBeenCalledOnce();
	});
});
