import { validateAndSanitizeUrl } from "@thoughtspot/mcp-auth";
import { misconfiguredResponse } from "./env-config";
import { escapeHtml, isHtml } from "./html-utils";
import { restrictInstancePrefill } from "./instance-prefill";
import { getActiveSpan } from "./metrics/tracing/tracing-utils";
import {
	type RedirectAllowlistConfig,
	askInstance,
	getRedirectAllowlistConfig,
	isDefaultAllowedRedirect,
} from "./redirect-allowlist";
import {
	type RedirectDenylist,
	getRedirectDenylist,
	isDeniedRedirect,
} from "./redirect-denylist";
import {
	describeRedirectTarget,
	isLoopbackRedirect,
	isSafeRedirectUri,
	redirectUriProblem,
} from "./redirect-uri";
import { PUBLIC_ROUTES } from "./routes";

// Stops two defects of @thoughtspot/mcp-auth 3.0.0 at this server's boundary:
// the consent page writes client_uri into an HTML attribute unescaped, and the
// callback page navigates to redirectTo without checking its scheme. It also
// names the redirect target on the consent page. CSP and frame
// protection on the OAuth pages come from mcp-auth itself (3.0.2+).
//
// Registration is open to anyone, so a client's name and redirect URI prove
// nothing about who it is. The guard therefore never lets an authorization code
// go to a destination on the deny list (redirect-denylist.ts), and, when the
// allowlist is enforced, only lets one go to a destination on the default list
// or allowed by the instance's admin (redirect-allowlist.ts).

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

const HTML_SPECIAL_CHARS = /["'<>`]/;
const REDIRECT_URIS_UPDATE_PATH = /^\/register\/[^/]+\/redirect-uris$/;
const CONSENT_SUBTITLE_SELECTOR = ".approval-subtitle";
const REDIRECT_BLOCKED_MESSAGE = "This redirect URI is not allowed.";
// Enough to recognise the URI in an error, without echoing a huge body back.
const MAX_QUOTED_URI_LENGTH = 200;

type GuardedRoute =
	| "register"
	| "redirect-update"
	| "authorize"
	| "authorize-submit"
	| "store-token";

export function isSafeClientUri(uri: unknown): boolean {
	return (
		uri === undefined ||
		uri === null ||
		(typeof uri === "string" && !HTML_SPECIAL_CHARS.test(uri))
	);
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

function logBlockedRedirect(step: string, uri: string): void {
	// Host only: the rest of the URI can carry an authorization code.
	console.warn(
		`OAuth redirect blocked at ${step}: ${describeRedirectTarget(uri)}`,
	);
}

/**
 * The redirect URI without its query, which carries the authorization code
 * once minted: enough to tell clients apart, such as Copilot Studio's
 * per-connector paths.
 */
function redirectUriForTrace(uri: string): string {
	try {
		const url = new URL(uri);
		return `${url.protocol}//${url.host}${url.pathname}`;
	} catch {
		return "unparseable";
	}
}

/** Puts the login's redirect on the request's span, so it can be searched. */
function traceRedirect(
	redirectUri: string,
	attributes: Record<string, string | boolean> = {},
): void {
	let target = "unparseable";
	try {
		target = describeRedirectTarget(redirectUri);
	} catch {
		// Keep the placeholder.
	}
	getActiveSpan()?.setAttributes({
		"oauth.redirect_host": target,
		"oauth.redirect_uri": redirectUriForTrace(redirectUri),
		...attributes,
	});
}

function quoteUri(uri: unknown): string {
	const quoted = JSON.stringify(uri) ?? String(uri);
	return quoted.length > MAX_QUOTED_URI_LENGTH
		? `${quoted.slice(0, MAX_QUOTED_URI_LENGTH)}...`
		: quoted;
}

/**
 * Returns an error naming the first redirect URI that can't be used, or
 * undefined. One bad URI refuses the whole request.
 */
function checkRedirectUris(
	uris: unknown,
	denylist: RedirectDenylist,
	step: string,
): string | undefined {
	if (uris === undefined) {
		return undefined;
	}
	if (!Array.isArray(uris)) {
		return "redirect_uris must be an array of URLs";
	}
	for (const uri of uris) {
		const problem = redirectUriProblem(uri);
		if (problem) {
			return `redirect_uri ${quoteUri(uri)} ${problem}`;
		}
		if (isDeniedRedirect(uri, denylist)) {
			logBlockedRedirect(step, uri);
			return `redirect_uri ${quoteUri(uri)} is not allowed on this server`;
		}
	}
	return undefined;
}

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
	const redirectError = checkRedirectUris(
		body.redirect_uris,
		denylist,
		"registration",
	);
	if (redirectError) {
		return rejectMetadata(redirectError);
	}
	if (!isSafeClientUri(body.client_uri)) {
		return rejectMetadata(
			"client_uri must not contain quotes, angle brackets or backticks",
		);
	}
	return null;
}

async function checkRedirectUpdate(
	request: Request,
	denylist: RedirectDenylist,
): Promise<Response | null> {
	const body = await readJson(request);
	if (body === TOO_LARGE) {
		return payloadTooLarge();
	}
	const redirectError = checkRedirectUris(
		body?.redirect_uris,
		denylist,
		"redirect update",
	);
	return redirectError ? rejectMetadata(redirectError) : null;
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

function showRedirectOnConsentPage(
	response: Response,
	redirectUri: string,
): Response {
	const target = `<strong>${escapeHtml(describeRedirectTarget(redirectUri))}</strong>`;
	const destination = isLoopbackRedirect(redirectUri)
		? `an application on this computer (${target})`
		: target;
	const notice = `<div class="approval-subtitle">You are granting access to ${destination}. Continue only if you started this connection.</div>`;
	return new HTMLRewriter()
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
	if (isDeniedRedirect(redirectUri, denylist)) {
		logBlockedRedirect("authorize", redirectUri);
		return new Response(REDIRECT_BLOCKED_MESSAGE, {
			status: 400,
			headers: { "Content-Type": "text/plain; charset=utf-8" },
		});
	}
	const response = await next(request, env, ctx);
	if (response.ok && isHtml(response)) {
		return showRedirectOnConsentPage(
			restrictInstancePrefill(response, env),
			redirectUri,
		);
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
	if (typeof body.redirectTo === "string") {
		traceRedirect(body.redirectTo);
	}
	if (!isSafeRedirectUri(body.redirectTo)) {
		return rejectStoreToken("invalid_redirect_uri");
	}
	// Covers logins already past /authorize when the deny list changes.
	if (isDeniedRedirect(body.redirectTo, denylist)) {
		logBlockedRedirect("store-token", body.redirectTo);
		return rejectStoreToken(REDIRECT_BLOCKED_MESSAGE);
	}
	return response;
}

// Where @thoughtspot/mcp-auth keeps an in-flight login (auth-state.ts). Read
// here for the login's redirect URI, which only that record holds.
const AUTH_STATE_KEY_PREFIX = "mcp_auth_state:";

interface StoredAuthState {
	oauthReqInfo?: { redirectUri?: unknown };
}

async function loadAuthState(
	env: any,
	stateId: string,
): Promise<StoredAuthState | null> {
	const kv: KVNamespace | undefined = env?.OAUTH_KV;
	if (!kv) {
		return null;
	}
	try {
		return await kv.get<StoredAuthState>(
			`${AUTH_STATE_KEY_PREFIX}${stateId}`,
			"json",
		);
	} catch {
		return null;
	}
}

// mcp-auth's own answer to a missing, expired or mismatched login state.
const AUTH_STATE_NOT_LOADED_MESSAGE =
	"This sign-in link has expired or was opened in a different browser. Restart the connection from your MCP client.";

function rejectStateNotLoaded(): Response {
	return new Response(AUTH_STATE_NOT_LOADED_MESSAGE, {
		status: 403,
		headers: {
			"Content-Type": "text/plain; charset=utf-8",
			"Cache-Control": "no-store",
		},
	});
}

// One message for every refusal: it doesn't say whether the admin, the
// instance or the check itself was the reason.
const REDIRECT_NOT_ALLOWLISTED_MESSAGE =
	"This application can't sign in to the Spotter MCP Server. Contact your ThoughtSpot administrator.";

// The consent form posts here and the browser shows the answer as it is,
// like the instance allowlist's refusal at the same step.
function rejectNotAllowlisted(): Response {
	return new Response(REDIRECT_NOT_ALLOWLISTED_MESSAGE, {
		status: 403,
		headers: {
			"Content-Type": "text/plain; charset=utf-8",
			"Cache-Control": "no-store",
		},
	});
}

/** The consent form's fields, read without consuming the request. */
async function readApprovalForm(
	request: Request,
): Promise<URLSearchParams | FormData | undefined | typeof TOO_LARGE> {
	const text = await readCappedText(request);
	if (text === undefined) {
		return TOO_LARGE;
	}
	try {
		return await new Response(text, {
			headers: {
				"Content-Type": request.headers.get("Content-Type") ?? "",
			},
		}).formData();
	} catch {
		// Not a form: mcp-auth rejects it.
		return undefined;
	}
}

/**
 * Checks the login's redirect against the allowlist when the user submits the
 * instance on the consent page, before they are sent to sign in. The instance
 * is the one mcp-auth stores for the rest of the login, so every later step
 * uses a checked pair. Submissions mcp-auth will reject anyway (no state or
 * instance, or an invalid instance) go on to it unchecked. A login state that
 * can't be loaded is refused when enforcing: mcp-auth reads the state itself
 * and could still go on, so letting it through would skip the check.
 */
async function checkRedirectAllowlist(
	request: Request,
	env: any,
	config: RedirectAllowlistConfig,
): Promise<Response | null> {
	getActiveSpan()?.setAttribute("oauth.redirect_allowlist.mode", config.mode);
	if (config.mode === "off") {
		return null;
	}
	const form = await readApprovalForm(request);
	if (form === TOO_LARGE) {
		return payloadTooLarge();
	}
	const stateId = form?.get("state");
	const rawInstanceUrl = form?.get("instanceUrl");
	if (
		typeof stateId !== "string" ||
		!stateId ||
		typeof rawInstanceUrl !== "string" ||
		!rawInstanceUrl
	) {
		return null;
	}
	let instanceUrl: string;
	try {
		// The same sanitizing mcp-auth applies before it stores the instance.
		instanceUrl = validateAndSanitizeUrl(rawInstanceUrl);
	} catch {
		return null;
	}
	const state = await loadAuthState(env, stateId);
	if (!state) {
		// Missing, expired, a KV error, or mcp-auth stores its state elsewhere.
		console.warn(
			`OAuth redirect allowlist: login state not loaded (${config.mode})`,
		);
		getActiveSpan()?.setAttributes({
			"oauth.redirect_allowlist.decision": "state_not_loaded",
			"oauth.redirect_allowlist.blocked": config.mode === "enforce",
		});
		return config.mode === "enforce" ? rejectStateNotLoaded() : null;
	}
	const redirectUri = state.oauthReqInfo?.redirectUri;
	if (typeof redirectUri !== "string" || !isSafeRedirectUri(redirectUri)) {
		// Not a shape mcp-auth writes: don't let it skip the check.
		console.warn("OAuth redirect allowlist: unreadable login state");
		getActiveSpan()?.setAttributes({
			"oauth.redirect_allowlist.decision": "unreadable_state",
			"oauth.redirect_allowlist.blocked": config.mode === "enforce",
		});
		return config.mode === "enforce" ? rejectNotAllowlisted() : null;
	}
	const instanceHost = new URL(instanceUrl).host;
	const isDefault = isDefaultAllowedRedirect(redirectUri, config.defaults);
	const instanceAnswer = isDefault
		? undefined
		: await askInstance(instanceUrl, redirectUri);
	const decision = isDefault
		? "default"
		: instanceAnswer === "allowed"
			? "instance_allowed"
			: "not_allowed";
	const blocked = decision === "not_allowed" && config.mode === "enforce";
	traceRedirect(redirectUri, {
		"oauth.instance_host": instanceHost,
		"oauth.redirect_allowlist.decision": decision,
		"oauth.redirect_allowlist.blocked": blocked,
		...(instanceAnswer && {
			"oauth.redirect_allowlist.instance_answer": instanceAnswer,
		}),
	});
	if (decision !== "not_allowed") {
		return null;
	}
	console.warn(
		`OAuth redirect not on the allowlist (${config.mode}, instance answer: ${instanceAnswer}): ${describeRedirectTarget(redirectUri)} for instance ${instanceHost}`,
	);
	return blocked ? rejectNotAllowlisted() : null;
}

function resolveGuardedRoute(
	method: string,
	pathname: string,
): GuardedRoute | undefined {
	if (method === "POST" && pathname === PUBLIC_ROUTES.register) {
		return "register";
	}
	if (method === "POST" && REDIRECT_URIS_UPDATE_PATH.test(pathname)) {
		return "redirect-update";
	}
	if (method === "GET" && pathname === PUBLIC_ROUTES.authorize) {
		return "authorize";
	}
	if (method === "POST" && pathname === PUBLIC_ROUTES.authorize) {
		return "authorize-submit";
	}
	if (method === "POST" && pathname === PUBLIC_ROUTES.storeToken) {
		return "store-token";
	}
	return undefined;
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
		const route = resolveGuardedRoute(request.method.toUpperCase(), pathname);
		if (route === undefined) {
			return next(request, env, ctx);
		}

		// Fail closed: a broken deny list must not let blocked hosts through.
		let denylist: RedirectDenylist;
		try {
			denylist = getRedirectDenylist(env);
		} catch (error) {
			return misconfiguredResponse("redirect deny list", error);
		}

		switch (route) {
			case "register":
				return (
					(await checkRegistration(request, denylist)) ??
					next(request, env, ctx)
				);
			case "redirect-update":
				return (
					(await checkRedirectUpdate(request, denylist)) ??
					next(request, env, ctx)
				);
			case "authorize":
				return guardAuthorizePage(request, env, ctx, next, denylist);
			case "authorize-submit": {
				let allowlist: RedirectAllowlistConfig;
				try {
					allowlist = getRedirectAllowlistConfig(env);
				} catch (error) {
					return misconfiguredResponse("redirect allowlist", error);
				}
				return (
					(await checkRedirectAllowlist(request, env, allowlist)) ??
					next(request, env, ctx)
				);
			}
			case "store-token":
				return guardStoreToken(await next(request, env, ctx), denylist);
		}
	};
}
