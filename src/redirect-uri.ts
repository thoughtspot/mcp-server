// Checks on an OAuth redirect URI that hold on every deployment, whatever the
// deny list says (redirect-denylist.ts).

const BLOCKED_REDIRECT_SCHEMES = new Set([
	"javascript:",
	"data:",
	"vbscript:",
	"file:",
	"blob:",
]);

// A code sent here stays on the user's own computer. URL.hostname keeps the
// brackets around an IPv6 address.
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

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

/**
 * Why a redirect URI can never receive a code, worded to follow the URI in an
 * error message, or undefined if it may.
 */
export function redirectUriProblem(uri: unknown): string | undefined {
	if (typeof uri !== "string") {
		return "must be a string";
	}
	// RFC 6749 section 3.1.2: a redirection endpoint must not include a
	// fragment. URL.hash is empty for a bare "#", so test the raw string.
	if (uri.includes("#")) {
		return "must not contain a fragment (#)";
	}
	let url: URL;
	try {
		url = new URL(uri);
	} catch {
		return "is not a valid URL";
	}
	// "https://good.example@evil.example" style URIs have no legitimate use.
	if (url.username || url.password) {
		return "must not contain credentials";
	}
	if (url.protocol === "http:" && !isLoopbackHost(url.hostname)) {
		return "may use http only on localhost, 127.0.0.1 or [::1]";
	}
	if (BLOCKED_REDIRECT_SCHEMES.has(url.protocol)) {
		return `must not use the ${url.protocol.slice(0, -1)} scheme`;
	}
	return undefined;
}

export function isSafeRedirectUri(uri: unknown): boolean {
	return redirectUriProblem(uri) === undefined;
}

/** The host, or the scheme and host of an app URI. Never the path or query. */
export function describeRedirectTarget(uri: string): string {
	const url = new URL(uri);
	if (url.protocol === "https:" || url.protocol === "http:") {
		return url.host;
	}
	return url.host ? `${url.protocol}//${url.host}` : url.protocol;
}
