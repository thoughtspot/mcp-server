import { EnvConfigError, parseJsonEnvVar } from "./env-config";

/**
 * OAuth redirect destinations that must never receive an authorization code.
 * A JSON array of hosts ("evil.example") and app schemes ("badapp://").
 */
export const REDIRECT_DENYLIST_ENV_VAR = "OAUTH_DENIED_REDIRECT_HOSTS";

/** A host also covers its subdomains, on every scheme and port. */
export type DeniedRedirect = { host: string } | { scheme: string };

export type RedirectDenylist = readonly DeniedRedirect[];

// "badapp://". Written with "//" because "com.example.app:" could be a
// reverse-DNS app scheme or a host with a stray colon.
const SCHEME_ENTRY = /^([a-z][a-z0-9+.-]*):\/\/$/i;
// A hostname, or an IPv6 address in brackets. No port, path or wildcard.
const HOST_ENTRY = /^(?:[^\s:/?#@\\[\]*%]+|\[[0-9a-f:.]+\])$/i;

/**
 * Puts a host in the form URL gives special-scheme hosts: percent-decoded,
 * lowercased and in punycode, without trailing dots. App-scheme URLs keep
 * their host as written, so both entries and candidates go through this.
 */
export function canonicalHost(host: string): string | undefined {
	let decoded = host;
	try {
		decoded = decodeURIComponent(host);
	} catch {
		// Keep it as written.
	}
	try {
		return new URL(`https://${decoded}`).hostname.replace(/\.+$/, "");
	} catch {
		return undefined;
	}
}

function parseEntry(entry: unknown): DeniedRedirect {
	const value = typeof entry === "string" ? entry.trim() : "";
	const scheme = SCHEME_ENTRY.exec(value)?.[1].toLowerCase();
	if (scheme === "http" || scheme === "https") {
		throw new EnvConfigError(
			`${REDIRECT_DENYLIST_ENV_VAR} entry ${JSON.stringify(entry)} would block every web redirect; list hosts instead`,
		);
	}
	if (scheme) {
		return { scheme: `${scheme}:` };
	}
	const host = HOST_ENTRY.test(value) ? canonicalHost(value) : undefined;
	if (!host) {
		throw new EnvConfigError(
			`${REDIRECT_DENYLIST_ENV_VAR} entry ${JSON.stringify(entry)} must be a host such as "evil.example" or an app scheme such as "badapp://"`,
		);
	}
	return { host };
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
	let url: URL;
	try {
		url = new URL(uri);
	} catch {
		return true;
	}
	const host = canonicalHost(url.hostname) ?? url.hostname.toLowerCase();
	return denylist.some((denied) =>
		"scheme" in denied
			? denied.scheme === url.protocol
			: host === denied.host || host.endsWith(`.${denied.host}`),
	);
}
