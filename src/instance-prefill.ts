import { validateAndSanitizeUrl } from "@thoughtspot/mcp-auth";

/**
 * Hosts, besides ThoughtSpot's own cloud domains, whose instance URL a
 * client's client_uri ("x-ts-host:<url>") may pre-fill on the consent page.
 * JSON array of hostnames, e.g. ["analytics.example.com"].
 */
export const PREFILL_INSTANCE_HOSTS_ENV_VAR = "OAUTH_PREFILL_INSTANCE_HOSTS";

// Any client can register a client_uri, so its instance is only pre-filled on
// domains ThoughtSpot runs. Anywhere else the user types their instance.
const PREFILL_INSTANCE_DOMAINS = [
	"thoughtspot.cloud",
	"thoughtspotstaging.cloud",
	"thoughtspotdev.cloud",
] as const;

const BARE_HOST = /^[a-z0-9.-]+$/;

let cachedRaw: unknown;
let cachedHosts: ReadonlySet<string> = new Set();

/**
 * Accepts a JSON string or an already-parsed array. A malformed value only
 * turns off the extra hosts: pre-fill is a convenience, so it is logged and
 * no sign-in is blocked.
 */
export function getPrefillInstanceHosts(
	env: Record<string, unknown> | undefined,
): ReadonlySet<string> {
	const raw = env?.[PREFILL_INSTANCE_HOSTS_ENV_VAR];
	if (raw === undefined || raw === null || raw === "") {
		return new Set();
	}
	if (raw === cachedRaw) {
		return cachedHosts;
	}
	let hosts: ReadonlySet<string> = new Set();
	try {
		const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
		if (!Array.isArray(parsed)) {
			throw new Error("must be a JSON array of hostnames");
		}
		hosts = new Set(
			parsed.map((entry) => {
				const host =
					typeof entry === "string" ? entry.trim().toLowerCase() : "";
				if (!BARE_HOST.test(host)) {
					throw new Error(`invalid entry ${JSON.stringify(entry)}`);
				}
				return host;
			}),
		);
	} catch (error) {
		console.error(
			`${PREFILL_INSTANCE_HOSTS_ENV_VAR} is ignored: ${(error as Error).message}`,
		);
	}
	cachedRaw = raw;
	cachedHosts = hosts;
	return hosts;
}

/** Whether the consent page may keep the instance a client_uri pre-fills. */
export function isTrustedInstancePrefill(
	clientUri: string | undefined,
	env: Record<string, unknown> | undefined,
): boolean {
	const match = clientUri?.match(/x-ts-host:(.*)/);
	if (!match) {
		return true;
	}
	const value = match[1].trim();
	// Credentials have no use in an instance URL, and mcp-auth's sanitizing
	// would hide them from the check below.
	if (value.includes("@")) {
		return false;
	}
	let url: URL;
	try {
		url = new URL(validateAndSanitizeUrl(value));
	} catch {
		return false;
	}
	if (url.protocol !== "https:") {
		return false;
	}
	const hostname = url.hostname;
	return (
		PREFILL_INSTANCE_DOMAINS.some((domain) =>
			hostname.endsWith(`.${domain}`),
		) || getPrefillInstanceHosts(env).has(hostname)
	);
}
