/**
 * Extra OAuth redirect destinations to approve, on top of the defaults below.
 * A JSON array of hosts ("chat.example.com"), exact callback URLs
 * ("https://chat.example.com/oauth/callback") or app destinations
 * ("myapp://oauth"). Matching is exact: no wildcards or subdomains.
 */
export const REDIRECT_ALLOWLIST_ENV_VAR = "OAUTH_ALLOWED_REDIRECT_HOSTS";

// A bare host approves every path on it; prefer a full callback URL where the
// client's callback is known and fixed.
const DEFAULT_ALLOWED_REDIRECTS: readonly string[] = [
	"claude.ai",
	"claude://claude.ai",
	"chatgpt.com",
	"vertexaisearch.cloud.google.com",
	"oauth2.slack.com",
	"global.consent.azure-apim.net",
	"www.cursor.com",
	"api.granola.ai",
	"app.notion.com",
	"teams.microsoft.com",
	"oauth.thoughtspot.app",
	"chat.thoughtspot.app",
	"agent.thoughtspot.app",
];

// A code sent here stays on the user's own computer. URL.hostname keeps the
// brackets around an IPv6 address.
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

const BARE_HOST = /^[a-z0-9.-]+(:\d+)?$/i;

interface AllowedRedirect {
	protocol: string;
	host: string;
	/** Undefined approves every path on the host. */
	pathname?: string;
}

export type RedirectAllowlist = readonly AllowedRedirect[];

export class RedirectAllowlistConfigError extends Error {}

function parseEntry(entry: unknown): AllowedRedirect {
	const value = typeof entry === "string" ? entry.trim() : "";
	const isBareHost = BARE_HOST.test(value);
	let url: URL;
	try {
		url = new URL(isBareHost ? `https://${value}` : value);
	} catch {
		throw new RedirectAllowlistConfigError(
			`${REDIRECT_ALLOWLIST_ENV_VAR} has an invalid entry ${JSON.stringify(entry)}`,
		);
	}
	if (
		!url.host ||
		url.host.includes("*") ||
		url.protocol === "http:" ||
		url.username ||
		url.password ||
		url.search ||
		url.hash
	) {
		throw new RedirectAllowlistConfigError(
			`${REDIRECT_ALLOWLIST_ENV_VAR} entry ${JSON.stringify(entry)} must be a host, an https callback URL or an app destination, without wildcards, credentials, query or fragment`,
		);
	}
	const hasPath = url.pathname !== "" && url.pathname !== "/";
	return {
		protocol: url.protocol,
		host: url.host,
		pathname: hasPath ? url.pathname : undefined,
	};
}

const DEFAULT_ALLOWLIST: RedirectAllowlist =
	DEFAULT_ALLOWED_REDIRECTS.map(parseEntry);

/**
 * Returns the defaults plus the configured entries. Throws
 * RedirectAllowlistConfigError on malformed config so callers fail closed.
 */
export function getRedirectAllowlist(
	env: Record<string, unknown> | undefined,
): RedirectAllowlist {
	const raw = env?.[REDIRECT_ALLOWLIST_ENV_VAR];
	if (
		raw === undefined ||
		raw === null ||
		(typeof raw === "string" && !raw.trim())
	) {
		return DEFAULT_ALLOWLIST;
	}
	let parsed: unknown = raw;
	if (typeof raw === "string") {
		try {
			parsed = JSON.parse(raw);
		} catch (error) {
			throw new RedirectAllowlistConfigError(
				`${REDIRECT_ALLOWLIST_ENV_VAR} is not valid JSON: ${(error as Error).message}`,
			);
		}
	}
	if (!Array.isArray(parsed)) {
		throw new RedirectAllowlistConfigError(
			`${REDIRECT_ALLOWLIST_ENV_VAR} must be a JSON array`,
		);
	}
	return [...DEFAULT_ALLOWLIST, ...parsed.map(parseEntry)];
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

/** Expects a URI that already passed isSafeRedirectUri. */
export function isApprovedRedirect(
	uri: string,
	allowlist: RedirectAllowlist,
): boolean {
	// RFC 6749 section 3.1.2: a redirection endpoint must not include a
	// fragment. URL.hash is empty for a bare "#", so test the raw string.
	if (uri.includes("#")) {
		return false;
	}
	if (isLoopbackRedirect(uri)) {
		return true;
	}
	const url = new URL(uri);
	// "https://claude.ai@evil.example" style URIs have no legitimate use here.
	if (url.username || url.password) {
		return false;
	}
	return allowlist.some(
		(allowed) =>
			allowed.protocol === url.protocol &&
			allowed.host === url.host &&
			(allowed.pathname === undefined || allowed.pathname === url.pathname),
	);
}
