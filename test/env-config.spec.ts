import { describe, expect, it, vi } from "vitest";
import {
	EnvConfigError,
	MISCONFIGURED_MESSAGE,
	misconfiguredResponse,
	parseJsonEnvVar,
} from "../src/env-config";

describe("parseJsonEnvVar", () => {
	it.each([undefined, null, "", "   "])("treats %s as unset", (raw) => {
		expect(parseJsonEnvVar("X", raw)).toBeUndefined();
	});

	it("parses a JSON string and passes an already-parsed value through", () => {
		expect(parseJsonEnvVar("X", '["a"]')).toEqual(["a"]);
		const value = { a: 1 };
		expect(parseJsonEnvVar("X", value)).toBe(value);
	});

	it("names the variable when the JSON is invalid", () => {
		expect(() => parseJsonEnvVar("MY_VAR", "{nope")).toThrow(EnvConfigError);
		expect(() => parseJsonEnvVar("MY_VAR", "{nope")).toThrow(
			/^MY_VAR is not valid JSON/,
		);
	});
});

describe("misconfiguredResponse", () => {
	it("logs the error and returns a 500", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const response = misconfiguredResponse("thing", new Error("bad"));
		expect(response.status).toBe(500);
		expect(await response.text()).toBe(MISCONFIGURED_MESSAGE);
		expect(log).toHaveBeenCalledWith(
			"Invalid thing configuration",
			expect.any(Error),
		);
		log.mockRestore();
	});
});
