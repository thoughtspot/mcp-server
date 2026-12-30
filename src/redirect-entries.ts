import { EnvConfigError } from "./env-config";

/**
 * One entry of a redirect list: a host, or an app scheme such as "cursor:"
 * that covers every URI using it. The deny and allow lists share this parser
 * and matcher so their security parsing can't drift apart.
 */
export type RedirectEntry = { host: string } | { scheme: string };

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

export interface RedirectEntryParseOptions {
	/** The variable the entry came from, for error messages. */
	envVar: string;
	/** What the list does to a matching redirect: "allow" or "block". */
	effect: "allow" | "block";
	/** Example entries for the error message, such as "claude.ai" and "cursor://". */
	hostExample: string;
	schemeExample: string;
}

/**
 * Parses one configured entry. Throws EnvConfigError for anything that is not
 * a plain host or an app scheme, and for "http://" or "https://", which would
 * cover every web redirect.
 */
export function parseRedirectEntry(
	entry: unknown,
	options: RedirectEntryParseOptions,
): RedirectEntry {
	const value = typeof entry === "string" ? entry.trim() : "";
	const scheme = SCHEME_ENTRY.exec(value)?.[1].toLowerCase();
	if (scheme === "http" || scheme === "https") {
		throw new EnvConfigError(
			`${options.envVar} entry ${JSON.stringify(entry)} would ${options.effect} every web redirect; list hosts instead`,
		);
	}
	if (scheme) {
		return { scheme: `${scheme}:` };
	}
	const host = HOST_ENTRY.test(value) ? canonicalHost(value) : undefined;
	if (!host) {
		throw new EnvConfigError(
			`${options.envVar} entry ${JSON.stringify(entry)} must be a host such as "${options.hostExample}" or an app scheme such as "${options.schemeExample}"`,
		);
	}
	return { host };
}

export interface RedirectMatchOptions {
	/** A host entry also covers its subdomains. */
	subdomains: boolean;
	/** A host entry covers only http and https URIs, not app schemes. */
	webOnly: boolean;
}

/**
 * Whether the URI matches any entry, or undefined if it does not parse: each
 * list decides which way that fails.
 */
export function matchesRedirectEntry(
	uri: string,
	entries: readonly RedirectEntry[],
	options: RedirectMatchOptions,
): boolean | undefined {
	let url: URL;
	try {
		url = new URL(uri);
	} catch {
		return undefined;
	}
	const host = canonicalHost(url.hostname) ?? url.hostname.toLowerCase();
	const isWeb = url.protocol === "https:" || url.protocol === "http:";
	return entries.some((entry) => {
		if ("scheme" in entry) {
			return entry.scheme === url.protocol;
		}
		if (options.webOnly && !isWeb) {
			return false;
		}
		return (
			host === entry.host ||
			(options.subdomains && host.endsWith(`.${entry.host}`))
		);
	});
}
