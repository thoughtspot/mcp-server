/**
 * OAuth redirect destinations that must never receive an authorization code.
 * A JSON array of hosts ("evil.example"), URLs ("https://evil.example/cb") or
 * app schemes ("badapp:"). See parseEntry for what each form blocks.
 */
export const REDIRECT_DENYLIST_ENV_VAR = "OAUTH_DENIED_REDIRECT_HOSTS";

// A code sent here stays on the user's own computer. URL.hostname keeps the
// brackets around an IPv6 address.
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

// A host with an optional port, and nothing else.
const BARE_HOST = /^[^\s:/?#@\\]+(:\d+)?$/;

interface DeniedRedirect {
	/** Set only for app schemes: blocks that scheme alone. */
	protocol?: string;
	/** Blocks this host and every subdomain of it. Unset blocks the whole scheme. */
	hostname?: string;
}

export type RedirectDenylist = readonly DeniedRedirect[];

export class RedirectDenylistConfigError extends Error {}

/**
 * Hosts from special-scheme URLs come back lowercased, decoded and in
 * punycode. App-scheme hosts are opaque, so decode and lowercase them here.
 * Trailing dots are dropped, so "evil.example." is "evil.example".
 */
function normalizeHostname(hostname: string): string {
	let decoded = hostname;
	try {
		decoded = decodeURIComponent(hostname);
	} catch {
		// Keep it as it is.
	}
	return decoded.toLowerCase().replace(/\.+$/, "");
}

function configError(entry: unknown, reason: string) {
	return new RedirectDenylistConfigError(
		`${REDIRECT_DENYLIST_ENV_VAR} entry ${JSON.stringify(entry)} ${reason}`,
	);
}

/**
 * - A host, with or without a port, blocks that host and all its subdomains on
 *   every scheme and port.
 * - An http or https URL blocks its whole host the same way; its path is
 *   ignored.
 * - An app URL ("badapp://host") blocks that host on that scheme only, and
 *   "badapp:" or "badapp://" blocks the scheme entirely.
 */
function parseEntry(entry: unknown): DeniedRedirect {
	const value = typeof entry === "string" ? entry.trim() : "";
	if (!value) {
		throw configError(entry, "must be a non-empty string");
	}
	if (value.includes("*")) {
		throw configError(
			entry,
			"must not use wildcards: a host already blocks its subdomains",
		);
	}
	const isBareHost = BARE_HOST.test(value);
	let url: URL;
	try {
		url = new URL(isBareHost ? `https://${value}` : value);
	} catch {
		throw configError(entry, "is not a host or a URL");
	}
	const hostname = normalizeHostname(url.hostname);
	if (url.protocol === "http:" || url.protocol === "https:") {
		if (!hostname) {
			throw configError(entry, "has no host");
		}
		return { hostname };
	}
	return hostname
		? { protocol: url.protocol, hostname }
		: { protocol: url.protocol };
}

/**
 * Returns the configured entries, or an empty list when the variable is unset.
 * Throws RedirectDenylistConfigError on malformed config so callers fail
 * closed instead of silently letting blocked hosts through.
 */
export function getRedirectDenylist(
	env: Record<string, unknown> | undefined,
): RedirectDenylist {
	const raw = env?.[REDIRECT_DENYLIST_ENV_VAR];
	if (
		raw === undefined ||
		raw === null ||
		(typeof raw === "string" && !raw.trim())
	) {
		return [];
	}
	let parsed: unknown = raw;
	if (typeof raw === "string") {
		try {
			parsed = JSON.parse(raw);
		} catch (error) {
			throw new RedirectDenylistConfigError(
				`${REDIRECT_DENYLIST_ENV_VAR} is not valid JSON: ${(error as Error).message}`,
			);
		}
	}
	if (!Array.isArray(parsed)) {
		throw new RedirectDenylistConfigError(
			`${REDIRECT_DENYLIST_ENV_VAR} must be a JSON array`,
		);
	}
	return parsed.map(parseEntry);
}

export function isLoopbackHost(hostname: string): boolean {
	return LOOPBACK_HOSTS.has(hostname);
}

export function isLoopbackRedirect(uri: string): boolean {
	const url = new URL(uri);
	return (
		(url.protocol === "http:" || url.protocol === "https:") &&
		isLoopbackHost(url.hostname)
	);
}

/** True if the URI is on the deny list. A URI that does not parse is denied. */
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
	const hostname = normalizeHostname(url.hostname);
	return denylist.some((denied) => {
		if (denied.protocol !== undefined && denied.protocol !== url.protocol) {
			return false;
		}
		if (denied.hostname === undefined) {
			return true;
		}
		return (
			hostname === denied.hostname || hostname.endsWith(`.${denied.hostname}`)
		);
	});
}

/**
 * Whether an authorization code may be sent to this URI. Expects a URI that
 * already passed isSafeRedirectUri. The deny list applies to every host,
 * loopback included.
 */
export function isPermittedRedirect(
	uri: string,
	denylist: RedirectDenylist,
): boolean {
	// RFC 6749 section 3.1.2: a redirection endpoint must not include a
	// fragment. URL.hash is empty for a bare "#", so test the raw string.
	if (uri.includes("#")) {
		return false;
	}
	let url: URL;
	try {
		url = new URL(uri);
	} catch {
		return false;
	}
	// "https://good.example@evil.example" style URIs have no legitimate use.
	if (url.username || url.password) {
		return false;
	}
	return !isDeniedRedirect(uri, denylist);
}
