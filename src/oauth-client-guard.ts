import { validateAndSanitizeUrl } from "@thoughtspot/mcp-auth";
import { escapeHtml, isHtml } from "./html-utils";
import {
	type RedirectDenylist,
	getRedirectDenylist,
	isLoopbackHost,
	isLoopbackRedirect,
	isPermittedRedirect,
} from "./redirect-denylist";
import { PUBLIC_ROUTES } from "./routes";

// Stops two defects of @thoughtspot/mcp-auth 3.0.0 at this server's boundary:
// the consent page writes client_uri into an HTML attribute unescaped, and the
// callback page navigates to redirectTo without checking its scheme. It also
// names the client and its redirect target on the consent page. CSP and frame
// protection on the OAuth pages come from mcp-auth itself (3.0.2+).
//
// Registration is open to anyone, so a client's name and redirect URI prove
// nothing about who it is. The guard therefore never lets an authorization code
// go to a destination on the deny list (redirect-denylist.ts).

type FetchHandler = (
	request: Request,
	env: any,
	ctx: ExecutionContext,
) => Promise<Response>;

interface StoredClient {
	clientName?: string;
	clientUri?: string;
	redirectUris?: string[];
}

const BLOCKED_REDIRECT_SCHEMES = new Set([
	"javascript:",
	"data:",
	"vbscript:",
	"file:",
	"blob:",
]);
const HTML_SPECIAL_CHARS = /["'<>`]/;
const REDIRECT_URIS_UPDATE_PATH = /^\/register\/[^/]+\/redirect-uris$/;
const CONSENT_SUBTITLE_SELECTOR = ".approval-subtitle";
// The free-text instance field. A read-only one comes from a host's instance
// allowlist and holds an approved value, so it is left alone.
const INSTANCE_INPUT_SELECTOR = "input#instanceUrl:not([readonly])";

// Any client can register a client_uri of "x-ts-host:<url>", which mcp-auth
// pre-fills as the instance the user signs in to. Only ThoughtSpot-run domains
// are pre-filled; for any other instance the user types it.
const PREFILL_INSTANCE_DOMAINS = [
	"thoughtspot.cloud",
	"thoughtspotstaging.cloud",
] as const;
const REDIRECT_BLOCKED_MESSAGE = "This redirect URI is not allowed.";

export function isSafeRedirectUri(uri: unknown): boolean {
	if (typeof uri !== "string") {
		return false;
	}
	let parsed: URL;
	try {
		parsed = new URL(uri);
	} catch {
		return false;
	}
	if (parsed.protocol === "http:") {
		return isLoopbackHost(parsed.hostname);
	}
	return !BLOCKED_REDIRECT_SCHEMES.has(parsed.protocol);
}

export function isSafeClientUri(uri: unknown): boolean {
	return (
		uri === undefined ||
		uri === null ||
		(typeof uri === "string" && !HTML_SPECIAL_CHARS.test(uri))
	);
}

export function describeRedirectTarget(uri: string): string {
	const url = new URL(uri);
	if (url.protocol === "https:" || url.protocol === "http:") {
		return url.host;
	}
	return url.host ? `${url.protocol}//${url.host}` : url.protocol;
}

function rejectMetadata(description: string): Response {
	return new Response(
		JSON.stringify({
			error: "invalid_client_metadata",
			error_description: description,
		}),
		{
			status: 400,
			headers: { "Content-Type": "application/json; charset=utf-8" },
		},
	);
}

function rejectAuthorize(): Response {
	return new Response("Invalid client registration", {
		status: 400,
		headers: { "Content-Type": "text/plain; charset=utf-8" },
	});
}

// Same 1 MiB cap as the OAuth provider; oversized bodies go on to its 413.
const MAX_JSON_BODY_BYTES = 1048576;

// Counts bytes as they stream in, so a body without Content-Length is not
// buffered past the cap.
async function readCappedText(
	message: Request | Response,
): Promise<string | undefined> {
	const declared = Number.parseInt(
		message.headers.get("Content-Length") || "0",
		10,
	);
	if (declared > MAX_JSON_BODY_BYTES) {
		return undefined;
	}
	const body = message.clone().body;
	if (!body) {
		return "";
	}
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let size = 0;
	let text = "";
	for (;;) {
		const { done, value } = await reader.read();
		if (done) {
			return text + decoder.decode();
		}
		size += value.byteLength;
		if (size > MAX_JSON_BODY_BYTES) {
			// Not awaited: a cancelled clone settles only once the original is read.
			reader.cancel().catch(() => {});
			return undefined;
		}
		text += decoder.decode(value, { stream: true });
	}
}

// The provider caps by characters, the guard by bytes, so a multi-byte body
// can pass the provider while being over the guard's cap: refuse it rather
// than forward it unchecked.
const TOO_LARGE = Symbol("too large");

function payloadTooLarge(): Response {
	return new Response(
		JSON.stringify({
			error: "invalid_request",
			error_description: "Request payload too large, must be under 1 MiB",
		}),
		{
			status: 413,
			headers: { "Content-Type": "application/json; charset=utf-8" },
		},
	);
}

async function readJson(
	message: Request | Response,
): Promise<any | typeof TOO_LARGE> {
	const text = await readCappedText(message);
	if (text === undefined) {
		return TOO_LARGE;
	}
	try {
		return JSON.parse(text);
	} catch {
		// Malformed bodies go on to the handler, which rejects them.
		return undefined;
	}
}

function checkRedirectUris(uris: unknown): string | undefined {
	if (uris === undefined) {
		return undefined;
	}
	if (!Array.isArray(uris) || !uris.every(isSafeRedirectUri)) {
		return "redirect_uris must be valid URLs and must not use the javascript, data, vbscript, file or blob scheme";
	}
	return undefined;
}

function logBlockedRedirect(step: string, uri: string): void {
	// Host only: the rest of the URI can carry an authorization code.
	console.warn(
		`OAuth redirect blocked at ${step}: ${describeRedirectTarget(uri)}`,
	);
}

/** Returns the URIs that must not receive a code. */
function findBlockedRedirects(
	uris: unknown,
	denylist: RedirectDenylist,
): string[] {
	if (!Array.isArray(uris)) {
		return [];
	}
	return uris.filter((uri) => !isPermittedRedirect(uri, denylist));
}

/**
 * Returns a rejection, or null to forward the request. A registration with any
 * blocked redirect URI is refused as a whole.
 */
async function checkRegistration(
	request: Request,
	denylist: RedirectDenylist,
): Promise<Response | null> {
	const body = await readJson(request);
	if (body === TOO_LARGE) {
		return payloadTooLarge();
	}
	if (!body || typeof body !== "object") {
		return null;
	}
	const redirectError = checkRedirectUris(body.redirect_uris);
	if (redirectError) {
		return rejectMetadata(redirectError);
	}
	if (!isSafeClientUri(body.client_uri)) {
		return rejectMetadata(
			"client_uri must not contain quotes, angle brackets or backticks",
		);
	}
	return rejectBlockedRedirects("registration", body.redirect_uris, denylist);
}

function rejectBlockedRedirects(
	step: string,
	uris: unknown,
	denylist: RedirectDenylist,
): Response | null {
	const blocked = findBlockedRedirects(uris, denylist);
	if (blocked.length === 0) {
		return null;
	}
	for (const uri of blocked) {
		logBlockedRedirect(step, uri);
	}
	return rejectMetadata(REDIRECT_BLOCKED_MESSAGE);
}

async function loadClient(
	env: any,
	clientId: string,
): Promise<StoredClient | null> {
	const kv: KVNamespace | undefined = env?.OAUTH_KV;
	if (!kv) {
		return null;
	}
	return kv.get<StoredClient>(`client:${clientId}`, "json");
}

export function isTrustedInstancePrefill(
	clientUri: string | undefined,
): boolean {
	const match = clientUri?.match(/x-ts-host:(.*)/);
	if (!match) {
		return true;
	}
	let hostname: string;
	try {
		hostname = new URL(validateAndSanitizeUrl(match[1].trim())).hostname;
	} catch {
		return false;
	}
	return PREFILL_INSTANCE_DOMAINS.some((domain) =>
		hostname.endsWith(`.${domain}`),
	);
}

function showClientOnConsentPage(
	response: Response,
	client: StoredClient,
	redirectUri: string,
): Response {
	const name = client.clientName?.trim() || "An unnamed application";
	const target = `<strong>${escapeHtml(describeRedirectTarget(redirectUri))}</strong>`;
	const destination = isLoopbackRedirect(redirectUri)
		? `an application on this computer (${target})`
		: target;
	const notice = `<div class="approval-subtitle">You are granting access to ${destination}. It calls itself <strong>${escapeHtml(name)}</strong>, a name ThoughtSpot has not verified. Continue only if you started this connection.</div>`;
	const clearPrefill = !isTrustedInstancePrefill(client.clientUri);
	return new HTMLRewriter()
		.on(INSTANCE_INPUT_SELECTOR, {
			element(element) {
				if (clearPrefill) {
					element.setAttribute("value", "");
				}
			},
		})
		.on(CONSENT_SUBTITLE_SELECTOR, {
			element(element) {
				element.before(notice, { html: true });
			},
		})
		.transform(response);
}

async function guardAuthorizePage(
	request: Request,
	env: any,
	ctx: ExecutionContext,
	next: FetchHandler,
	denylist: RedirectDenylist,
): Promise<Response> {
	const url = new URL(request.url);
	const clientId = url.searchParams.get("client_id");
	const redirectUri = url.searchParams.get("redirect_uri");
	const client = clientId ? await loadClient(env, clientId) : null;
	// The provider skips its own redirect_uri check when the parameter is
	// missing, so require it here and match it exactly. The scheme and
	// client_uri checks cover clients registered before /register checked them.
	if (
		!client ||
		!redirectUri ||
		!client.redirectUris?.includes(redirectUri) ||
		!isSafeRedirectUri(redirectUri) ||
		!isSafeClientUri(client.clientUri)
	) {
		return rejectAuthorize();
	}
	// Covers clients registered before their host was put on the deny list.
	if (!isPermittedRedirect(redirectUri, denylist)) {
		logBlockedRedirect("authorize", redirectUri);
		return new Response(REDIRECT_BLOCKED_MESSAGE, {
			status: 400,
			headers: { "Content-Type": "text/plain; charset=utf-8" },
		});
	}
	const response = await next(request, env, ctx);
	if (response.ok && isHtml(response)) {
		return showClientOnConsentPage(response, client, redirectUri);
	}
	return response;
}

function rejectStoreToken(error: string): Response {
	return new Response(JSON.stringify({ error }), {
		status: 400,
		headers: { "Content-Type": "application/json; charset=utf-8" },
	});
}

async function guardStoreToken(
	response: Response,
	denylist: RedirectDenylist,
): Promise<Response> {
	if (!response.ok) {
		return response;
	}
	const body = await readJson(response);
	if (body === TOO_LARGE) {
		return payloadTooLarge();
	}
	if (body?.redirectTo === undefined) {
		return response;
	}
	if (!isSafeRedirectUri(body.redirectTo)) {
		return rejectStoreToken("invalid_redirect_uri");
	}
	// Covers logins already past /authorize when the deny list changes.
	if (!isPermittedRedirect(body.redirectTo, denylist)) {
		logBlockedRedirect("store-token", body.redirectTo);
		return rejectStoreToken(REDIRECT_BLOCKED_MESSAGE);
	}
	return response;
}

export function withOAuthClientGuard(next: FetchHandler): FetchHandler {
	return async (request, env, ctx) => {
		// Hono routes on the percent-decoded path, so match on it too:
		// /%61uthorize must not skip the checks below.
		let pathname: string;
		try {
			pathname = decodeURI(new URL(request.url).pathname);
		} catch {
			return new Response("Bad request", { status: 400 });
		}
		const method = request.method.toUpperCase();
		const isRegister = method === "POST" && pathname === PUBLIC_ROUTES.register;
		const isRedirectUpdate =
			method === "POST" && REDIRECT_URIS_UPDATE_PATH.test(pathname);
		const isAuthorizePage =
			method === "GET" && pathname === PUBLIC_ROUTES.authorize;
		const isStoreToken =
			method === "POST" && pathname === PUBLIC_ROUTES.storeToken;
		if (!isRegister && !isRedirectUpdate && !isAuthorizePage && !isStoreToken) {
			return next(request, env, ctx);
		}

		// Fail closed: a broken deny list must not let blocked hosts through.
		let denylist: RedirectDenylist;
		try {
			denylist = getRedirectDenylist(env);
		} catch (error) {
			console.error("Invalid redirect deny list configuration", error);
			return new Response("Internal Server Error", { status: 500 });
		}

		if (isRegister) {
			return (
				(await checkRegistration(request, denylist)) ?? next(request, env, ctx)
			);
		}
		if (isRedirectUpdate) {
			const body = await readJson(request);
			if (body === TOO_LARGE) {
				return payloadTooLarge();
			}
			const redirectError = checkRedirectUris(body?.redirect_uris);
			if (redirectError) {
				return rejectMetadata(redirectError);
			}
			return (
				rejectBlockedRedirects(
					"redirect update",
					body?.redirect_uris,
					denylist,
				) ?? next(request, env, ctx)
			);
		}
		if (isAuthorizePage) {
			return guardAuthorizePage(request, env, ctx, next, denylist);
		}
		return guardStoreToken(await next(request, env, ctx), denylist);
	};
}
