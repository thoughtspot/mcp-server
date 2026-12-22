/** A malformed environment variable. Callers decide whether to fail closed. */
export class EnvConfigError extends Error {}

/**
 * Reads a JSON-valued environment variable. Cloudflare passes a plain-text
 * variable as a string and a JSON-typed one already parsed, so both are
 * accepted. Returns undefined when the variable is unset or blank, and throws
 * EnvConfigError when a string value is not valid JSON.
 */
export function parseJsonEnvVar(name: string, raw: unknown): unknown {
	if (raw === undefined || raw === null) {
		return undefined;
	}
	if (typeof raw !== "string") {
		return raw;
	}
	if (!raw.trim()) {
		return undefined;
	}
	try {
		return JSON.parse(raw);
	} catch (error) {
		throw new EnvConfigError(
			`${name} is not valid JSON: ${(error as Error).message}`,
		);
	}
}

export const MISCONFIGURED_MESSAGE = "Internal Server Error";

/** The response for a request that a malformed setting must not let through. */
export function misconfiguredResponse(
	setting: string,
	error: unknown,
): Response {
	console.error(`Invalid ${setting} configuration`, error);
	return new Response(MISCONFIGURED_MESSAGE, { status: 500 });
}
