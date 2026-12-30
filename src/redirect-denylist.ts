import { EnvConfigError, parseJsonEnvVar } from "./env-config";
import {
	type RedirectEntry,
	matchesRedirectEntry,
	parseRedirectEntry,
} from "./redirect-entries";

export { canonicalHost } from "./redirect-entries";

/**
 * OAuth redirect destinations that must never receive an authorization code.
 * A JSON array of hosts ("evil.example") and app schemes ("badapp://").
 */
export const REDIRECT_DENYLIST_ENV_VAR = "OAUTH_DENIED_REDIRECT_HOSTS";

/** A host also covers its subdomains, on every scheme and port. */
export type DeniedRedirect = RedirectEntry;

export type RedirectDenylist = readonly DeniedRedirect[];

function parseEntry(entry: unknown): DeniedRedirect {
	return parseRedirectEntry(entry, {
		envVar: REDIRECT_DENYLIST_ENV_VAR,
		effect: "block",
		hostExample: "evil.example",
		schemeExample: "badapp://",
	});
}

/**
 * Returns the configured entries, or an empty list when the variable is unset.
 * Throws EnvConfigError on malformed config so callers fail closed instead of
 * letting blocked hosts through.
 */
export function getRedirectDenylist(
	env: Record<string, unknown> | undefined,
): RedirectDenylist {
	const parsed = parseJsonEnvVar(
		REDIRECT_DENYLIST_ENV_VAR,
		env?.[REDIRECT_DENYLIST_ENV_VAR],
	);
	if (parsed === undefined) {
		return [];
	}
	if (!Array.isArray(parsed)) {
		throw new EnvConfigError(
			`${REDIRECT_DENYLIST_ENV_VAR} must be a JSON array`,
		);
	}
	return parsed.map(parseEntry);
}

/**
 * True if the URI is on the deny list, loopback included. A URI that does not
 * parse is denied. Run isSafeRedirectUri as well: this only consults the list.
 */
export function isDeniedRedirect(
	uri: string,
	denylist: RedirectDenylist,
): boolean {
	return (
		matchesRedirectEntry(uri, denylist, { subdomains: true, webOnly: false }) ??
		true
	);
}
