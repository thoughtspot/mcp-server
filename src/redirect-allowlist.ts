import { EnvConfigError, parseJsonEnvVar } from "./env-config";
import { canonicalHost } from "./redirect-denylist";

/**
 * Whether OAuth redirects must be on an allowlist: "off" (default), "warn"
 * (allow but log what enforce would block) or "enforce".
 */
export const REDIRECT_ALLOWLIST_MODE_ENV_VAR = "OAUTH_REDIRECT_ALLOWLIST_MODE";

/**
 * Redirect destinations every instance accepts, such as well-known MCP
 * clients. A JSON array of hosts ("claude.ai") and app schemes ("cursor://").
 */
export const DEFAULT_ALLOWED_REDIRECTS_ENV_VAR =
	"OAUTH_DEFAULT_ALLOWED_REDIRECTS";

export type RedirectAllowlistMode = "off" | "warn" | "enforce";

/** A host matches exactly, on any port. A scheme matches every URI using it. */
export type AllowedRedirect = { host: string } | { scheme: string };

export interface RedirectAllowlistConfig {
	mode: RedirectAllowlistMode;
	defaults: readonly AllowedRedirect[];
}

/**
 * Answers whether the instance's admin has allowed a redirect host. Like the
 * rest of /system/config it needs no session; the instance never reveals the
 * list itself.
 */
export const INSTANCE_REDIRECT_CHECK_PATH =
	"/callosum/v1/system/config/mcp/redirect/validate";

const INSTANCE_CHECK_TIMEOUT_MS = 5000;

const MODES = new Set<RedirectAllowlistMode>(["off", "warn", "enforce"]);
const SCHEME_ENTRY = /^([a-z][a-z0-9+.-]*):\/\/$/i;
const HOST_ENTRY = /^(?:[^\s:/?#@\\[\]*%]+|\[[0-9a-f:.]+\])$/i;

function parseMode(raw: unknown): RedirectAllowlistMode {
	if (raw === undefined || raw === null || raw === "") {
		return "off";
	}
	const mode = typeof raw === "string" ? raw.trim().toLowerCase() : "";
	if (!MODES.has(mode as RedirectAllowlistMode)) {
		throw new EnvConfigError(
			`${REDIRECT_ALLOWLIST_MODE_ENV_VAR} must be "off", "warn" or "enforce"`,
		);
	}
	return mode as RedirectAllowlistMode;
}

function parseEntry(entry: unknown): AllowedRedirect {
	const value = typeof entry === "string" ? entry.trim() : "";
	const scheme = SCHEME_ENTRY.exec(value)?.[1].toLowerCase();
	if (scheme === "http" || scheme === "https") {
		throw new EnvConfigError(
			`${DEFAULT_ALLOWED_REDIRECTS_ENV_VAR} entry ${JSON.stringify(entry)} would allow every web redirect; list hosts instead`,
		);
	}
	if (scheme) {
		return { scheme: `${scheme}:` };
	}
	const host = HOST_ENTRY.test(value) ? canonicalHost(value) : undefined;
	if (!host) {
		throw new EnvConfigError(
			`${DEFAULT_ALLOWED_REDIRECTS_ENV_VAR} entry ${JSON.stringify(entry)} must be a host such as "claude.ai" or an app scheme such as "cursor://"`,
		);
	}
	return { host };
}

/**
 * Reads both variables. Throws EnvConfigError on malformed config so callers
 * fail closed instead of letting unlisted redirects through.
 */
export function getRedirectAllowlistConfig(
	env: Record<string, unknown> | undefined,
): RedirectAllowlistConfig {
	const mode = parseMode(env?.[REDIRECT_ALLOWLIST_MODE_ENV_VAR]);
	const parsed = parseJsonEnvVar(
		DEFAULT_ALLOWED_REDIRECTS_ENV_VAR,
		env?.[DEFAULT_ALLOWED_REDIRECTS_ENV_VAR],
	);
	if (parsed === undefined) {
		return { mode, defaults: [] };
	}
	if (!Array.isArray(parsed)) {
		throw new EnvConfigError(
			`${DEFAULT_ALLOWED_REDIRECTS_ENV_VAR} must be a JSON array`,
		);
	}
	return { mode, defaults: parsed.map(parseEntry) };
}

/** True if the URI's host or app scheme is on the default list. */
export function isDefaultAllowedRedirect(
	uri: string,
	defaults: readonly AllowedRedirect[],
): boolean {
	let url: URL;
	try {
		url = new URL(uri);
	} catch {
		return false;
	}
	const host = canonicalHost(url.hostname) ?? url.hostname.toLowerCase();
	return defaults.some((allowed) =>
		"scheme" in allowed
			? allowed.scheme === url.protocol
			: (url.protocol === "https:" || url.protocol === "http:") &&
				host === allowed.host,
	);
}

/**
 * How the instance answered: "allowed" or "denied" by its admin, or no usable
 * answer: "unsupported" (an older release without the endpoint), "error" or
 * "timeout". Only "allowed" lets a redirect through.
 */
export type InstanceAnswer =
	| "allowed"
	| "denied"
	| "unsupported"
	| "error"
	| "timeout";

/**
 * Asks the instance whether its admin allowed the redirect. The endpoint needs
 * no session and sends none: it is asked before the user signs in, and its
 * answer never depends on who is asking.
 */
export async function askInstance(
	instanceUrl: string,
	redirectUri: string,
): Promise<InstanceAnswer> {
	try {
		const response = await fetch(
			`${instanceUrl.replace(/\/+$/, "")}${INSTANCE_REDIRECT_CHECK_PATH}`,
			{
				method: "POST",
				headers: {
					Accept: "application/json",
					"Content-Type": "application/x-www-form-urlencoded",
					"X-Requested-By": "ThoughtSpot",
					"user-agent": "ThoughtSpot-ts-client",
				},
				body: new URLSearchParams({ redirect_uri: redirectUri }),
				redirect: "manual",
				signal: AbortSignal.timeout(INSTANCE_CHECK_TIMEOUT_MS),
			},
		);
		// An older release answers 404, or 401 when its session filter, which
		// doesn't know the path, asks for a login before routing.
		if (response.status === 404 || response.status === 401) {
			return "unsupported";
		}
		if (!response.ok) {
			console.warn(
				`Redirect allowlist check failed on the instance: status ${response.status}`,
			);
			return "error";
		}
		// A page instead of an answer, such as a standby or error page, means
		// the check didn't reach Callosum; name it rather than log a parse error.
		const contentType = response.headers.get("Content-Type") ?? "";
		if (!/^application\/json\b/i.test(contentType)) {
			console.warn(
				`Redirect allowlist check: unexpected answer from the instance: ${response.status} ${contentType || "no content type"}`,
			);
			return "error";
		}
		const body = (await response.json()) as { allowed?: unknown } | null;
		if (body?.allowed === true) {
			return "allowed";
		}
		if (body?.allowed === false) {
			return "denied";
		}
		console.warn(
			"Redirect allowlist check: unexpected answer from the instance",
		);
		return "error";
	} catch (error) {
		if ((error as Error)?.name === "TimeoutError") {
			return "timeout";
		}
		console.warn("Redirect allowlist check failed on the instance", error);
		return "error";
	}
}
