import { afterEach, describe, expect, it, vi } from "vitest";
import { EnvConfigError } from "../src/env-config";
import {
	DEFAULT_ALLOWED_REDIRECTS_ENV_VAR,
	INSTANCE_REDIRECT_CHECK_PATH,
	REDIRECT_ALLOWLIST_MODE_ENV_VAR,
	getRedirectAllowlistConfig,
	isAllowedByInstance,
	isDefaultAllowedRedirect,
} from "../src/redirect-allowlist";

const defaultsOf = (entries: unknown) =>
	getRedirectAllowlistConfig({ [DEFAULT_ALLOWED_REDIRECTS_ENV_VAR]: entries })
		.defaults;

describe("getRedirectAllowlistConfig", () => {
	it("is off with no defaults when unset", () => {
		expect(getRedirectAllowlistConfig({})).toEqual({
			mode: "off",
			defaults: [],
		});
		expect(getRedirectAllowlistConfig(undefined).mode).toBe("off");
	});

	it.each([
		["warn", "warn"],
		[" Enforce ", "enforce"],
		["off", "off"],
		["", "off"],
	])("reads mode %j", (raw, mode) => {
		expect(
			getRedirectAllowlistConfig({ [REDIRECT_ALLOWLIST_MODE_ENV_VAR]: raw })
				.mode,
		).toBe(mode);
	});

	it.each(["block", "true", 1])("rejects mode %j", (raw) => {
		expect(() =>
			getRedirectAllowlistConfig({ [REDIRECT_ALLOWLIST_MODE_ENV_VAR]: raw }),
		).toThrow(EnvConfigError);
	});

	it("parses hosts and app schemes, from a string or parsed JSON", () => {
		const expected = [
			{ host: "claude.ai" },
			{ host: "localhost" },
			{ host: "[::1]" },
			{ scheme: "cursor:" },
		];
		expect(
			defaultsOf('["Claude.AI.", "localhost", "[::1]", "cursor://"]'),
		).toEqual(expected);
		expect(
			defaultsOf(["Claude.AI.", "localhost", "[::1]", "cursor://"]),
		).toEqual(expected);
	});

	it.each([
		'"claude.ai"',
		'{"claude.ai": true}',
		'["https://"]',
		'["https://claude.ai"]',
		'["claude.ai:443"]',
		'["*.claude.ai"]',
		'["claude.ai/cb"]',
		"[1]",
		"not json",
	])("rejects %s", (raw) => {
		expect(() => defaultsOf(raw)).toThrow(EnvConfigError);
	});
});

describe("isDefaultAllowedRedirect", () => {
	const defaults = defaultsOf(
		'["claude.ai", "localhost", "127.0.0.1", "[::1]", "cursor://"]',
	);

	it.each([
		"https://claude.ai/api/mcp/auth_callback",
		"https://CLAUDE.ai./cb",
		"https://claude.ai:8443/cb",
		"http://localhost:6274/callback",
		"http://127.0.0.1:33418/",
		"http://[::1]:8080/cb",
		"cursor://anysphere.cursor-mcp/oauth/callback",
	])("allows %s", (uri) => {
		expect(isDefaultAllowedRedirect(uri, defaults)).toBe(true);
	});

	it.each([
		"https://evil.claude.ai/cb",
		"https://claude.ai.evil.example/cb",
		"https://evilclaude.ai/cb",
		"myapp://claude.ai/cb",
		"vscode://cb",
		"not a url",
	])("does not allow %s", (uri) => {
		expect(isDefaultAllowedRedirect(uri, defaults)).toBe(false);
	});

	it("allows nothing with no defaults", () => {
		expect(isDefaultAllowedRedirect("https://claude.ai/cb", [])).toBe(false);
	});
});

describe("isAllowedByInstance", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	function stubFetch(response: Response | Error) {
		const fetchMock = vi.fn(async () => {
			if (response instanceof Error) {
				throw response;
			}
			return response;
		});
		vi.stubGlobal("fetch", fetchMock);
		vi.spyOn(console, "warn").mockImplementation(() => {});
		return fetchMock;
	}

	it("asks the instance as the signed-in user", async () => {
		const fetchMock = stubFetch(Response.json({ allowed: true }));
		await expect(
			isAllowedByInstance(
				"https://acme.thoughtspot.cloud/",
				"tok",
				"https://chat.acme.com/cb?x=1",
			),
		).resolves.toBe(true);
		const [url, init] = fetchMock.mock.calls[0] as unknown as [
			string,
			RequestInit,
		];
		expect(url).toBe(
			`https://acme.thoughtspot.cloud${INSTANCE_REDIRECT_CHECK_PATH}`,
		);
		expect(init.method).toBe("POST");
		expect(new Headers(init.headers).get("Authorization")).toBe("Bearer tok");
		expect(String(init.body)).toBe(
			"redirect_uri=https%3A%2F%2Fchat.acme.com%2Fcb%3Fx%3D1",
		);
	});

	it.each([
		["a refusal", Response.json({ allowed: false })],
		["a non-boolean answer", Response.json({ allowed: "true" })],
		["an empty answer", Response.json(null)],
		["an older instance", new Response("Not found", { status: 404 })],
		["an error", new Response("oops", { status: 500 })],
		["a non-JSON body", new Response("<html>", { status: 200 })],
		["a network failure", new Error("timeout")],
	])("counts %s as not allowed", async (_name, response) => {
		stubFetch(response);
		await expect(
			isAllowedByInstance(
				"https://acme.thoughtspot.cloud",
				"tok",
				"https://x/cb",
			),
		).resolves.toBe(false);
	});
});
