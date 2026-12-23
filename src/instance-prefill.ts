import { validateAndSanitizeUrl } from "@thoughtspot/mcp-auth";
import { parseJsonEnvVar } from "./env-config";

/**
 * Instances, besides ThoughtSpot's own cloud domains, that a client's
 * client_uri ("x-ts-host:<url>") may pre-fill on the consent page. JSON array
 * of hostnames or https URLs, e.g. ["analytics.example.com"]. Matched by exact
 * origin, port included.
 */
export const PREFILL_INSTANCE_HOSTS_ENV_VAR = "OAUTH_PREFILL_INSTANCE_HOSTS";

// Any client can register a client_uri, so its instance is only pre-filled on
// domains ThoughtSpot runs. Anywhere else the user types their instance.
const PREFILL_INSTANCE_DOMAINS = [
	"thoughtspot.cloud",
	"thoughtspotstaging.cloud",
	"thoughtspotdev.cloud",
] as const;

// The free-text instance field. A read-only one comes from a host's instance
// allowlist and holds an approved value, so it is left alone.
const INSTANCE_INPUT_SELECTOR = "input#instanceUrl:not([readonly])";

function toOrigin(value: string): string | undefined {
	try {
		return validateAndSanitizeUrl(value);
	} catch {
		return undefined;
	}
}

/**
 * The origins listed in the env var. Pre-fill is a convenience, so a bad
 * value or entry is logged and skipped rather than blocking any sign-in.
 */
export function getPrefillInstanceOrigins(
	env: Record<string, unknown> | undefined,
): ReadonlySet<string> {
	const name = PREFILL_INSTANCE_HOSTS_ENV_VAR;
	let parsed: unknown;
	try {
		parsed = parseJsonEnvVar(name, env?.[name]);
	} catch (error) {
		console.error(`${name} is ignored: ${(error as Error).message}`);
		return new Set();
	}
	if (parsed === undefined) {
		return new Set();
	}
	if (!Array.isArray(parsed)) {
		console.error(`${name} is ignored: it must be a JSON array`);
		return new Set();
	}
	const origins = new Set<string>();
	for (const entry of parsed) {
		// A wildcard, credentials or another scheme would parse to some origin
		// (ftp://a.example.com becomes https://ftp) but never mean it.
		const origin =
			typeof entry === "string" &&
			!/[*@]/.test(entry) &&
			(!entry.includes("://") || entry.startsWith("https://"))
				? toOrigin(entry)
				: undefined;
		if (origin) {
			origins.add(origin);
		} else {
			console.error(
				`${name} entry ${JSON.stringify(entry)} is ignored: it must be a hostname or an https URL`,
			);
		}
	}
	return origins;
}

/**
 * The instance to show for a pre-filled value: its sanitized origin when it
 * is trusted, otherwise "" so the user types their own.
 */
export function trustedPrefill(
	value: string,
	trustedOrigins: ReadonlySet<string>,
): string {
	// toOrigin gives an https origin, with the port only when it isn't 443, so
	// a suffix match also refuses another port (it ends in ":8443").
	const origin = toOrigin(value);
	if (!origin) {
		return "";
	}
	const trusted =
		trustedOrigins.has(origin) ||
		PREFILL_INSTANCE_DOMAINS.some((domain) => origin.endsWith(`.${domain}`));
	return trusted ? origin : "";
}

/**
 * Rewrites the consent page's free-text instance field so the value checked,
 * shown and submitted is the same trusted origin, or empty.
 */
export function restrictInstancePrefill(
	response: Response,
	env: Record<string, unknown> | undefined,
): Response {
	const trustedOrigins = getPrefillInstanceOrigins(env);
	return new HTMLRewriter()
		.on(INSTANCE_INPUT_SELECTOR, {
			element(input) {
				input.setAttribute(
					"value",
					trustedPrefill(input.getAttribute("value") ?? "", trustedOrigins),
				);
			},
		})
		.transform(response);
}
