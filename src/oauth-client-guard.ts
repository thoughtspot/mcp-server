import { PUBLIC_ROUTES } from "./routes";

// Stops two defects of @thoughtspot/mcp-auth 3.0.0 at this server's boundary:
// the consent page writes client_uri into an HTML attribute unescaped, and the
// callback page navigates to redirectTo without checking its scheme. It also
// names the client and its redirect target on the consent page, and sends a
// nonce-based CSP with frame-ancestors 'none' on the consent and callback pages.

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
const CSP_BASE =
	"default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' https: data:; base-uri 'none'; frame-ancestors 'none'";
// The consent form posts to /authorize, which redirects to the user's instance.
const CONSENT_CSP = "form-action 'self' https:";
// The callback page fetches the session token from the user's instance.
const CALLBACK_CSP = "connect-src 'self' https:; form-action 'none'";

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
		return parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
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

function escapeHtml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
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

async function checkRegistration(request: Request): Promise<Response | null> {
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
	return null;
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

function showClientOnConsentPage(
	response: Response,
	client: StoredClient,
	redirectUri: string,
): Response {
	const name = client.clientName?.trim() || "An unnamed application";
	const notice = `<div class="approval-subtitle">You are granting access to <strong>${escapeHtml(name)}</strong>. After you allow, you will be sent to <strong>${escapeHtml(describeRedirectTarget(redirectUri))}</strong>. Continue only if you started this connection.</div>`;
	return new HTMLRewriter()
		.on(CONSENT_SUBTITLE_SELECTOR, {
			element(element) {
				element.before(notice, { html: true });
			},
		})
		.transform(response);
}

function isHtml(response: Response): boolean {
	return Boolean(
		response.headers.get("Content-Type")?.toLowerCase().includes("text/html"),
	);
}

// Both pages carry inline scripts, so allow them by a per-response nonce. The
// consent page's inline onclick cannot carry a nonce: bind it from a script.
// mcp-auth 3.0.2+ renders the nonces and sends this policy itself; keep it, since
// its nonces sit only on the template's scripts. Browsers enforce every CSP header,
// so a second one still forces frame protection whatever the upstream policy says.
// shortcut: on older mcp-auth this stamps every <script>, injected ones too, so the
// CSP adds no XSS protection there; delete this once mcp-auth >= 3.0.2 is required.
function withPageSecurity(response: Response, directives: string): Response {
	if (response.headers.has("Content-Security-Policy")) {
		const headers = new Headers(response.headers);
		headers.append("Content-Security-Policy", "frame-ancestors 'none'");
		headers.set("X-Frame-Options", "DENY");
		return new Response(response.body, {
			status: response.status,
			statusText: response.statusText,
			headers,
		});
	}
	const nonce = crypto.randomUUID().replaceAll("-", "");
	let removedOnclick = false;
	const rewritten = new HTMLRewriter()
		.on("script", {
			element(element) {
				element.setAttribute("nonce", nonce);
			},
		})
		.on("[onclick]", {
			element(element) {
				element.removeAttribute("onclick");
				removedOnclick = true;
			},
		})
		.on("body", {
			element(element) {
				// Bind Cancel only if we removed its handler (the callback page has none).
				element.onEndTag((end) => {
					if (removedOnclick) {
						end.before(
							`<script nonce="${nonce}">document.querySelector(".button-cancel")?.addEventListener("click",function(){history.back()});</script>`,
							{ html: true },
						);
					}
				});
			},
		})
		.transform(response);
	const headers = new Headers(rewritten.headers);
	headers.set(
		"Content-Security-Policy",
		`${CSP_BASE}; script-src 'nonce-${nonce}'; ${directives}`,
	);
	headers.set("X-Frame-Options", "DENY");
	return new Response(rewritten.body, {
		status: rewritten.status,
		statusText: rewritten.statusText,
		headers,
	});
}

async function guardAuthorizePage(
	request: Request,
	env: any,
	ctx: ExecutionContext,
	next: FetchHandler,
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
	const response = await next(request, env, ctx);
	if (response.ok && isHtml(response)) {
		return withPageSecurity(
			showClientOnConsentPage(response, client, redirectUri),
			CONSENT_CSP,
		);
	}
	return response;
}

async function guardStoreToken(response: Response): Promise<Response> {
	if (!response.ok) {
		return response;
	}
	const body = await readJson(response);
	if (body === TOO_LARGE) {
		return payloadTooLarge();
	}
	if (body?.redirectTo !== undefined && !isSafeRedirectUri(body.redirectTo)) {
		return new Response(JSON.stringify({ error: "invalid_redirect_uri" }), {
			status: 400,
			headers: { "Content-Type": "application/json; charset=utf-8" },
		});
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

		if (method === "POST" && pathname === PUBLIC_ROUTES.register) {
			const rejection = await checkRegistration(request);
			if (rejection) {
				return rejection;
			}
		}
		if (method === "POST" && REDIRECT_URIS_UPDATE_PATH.test(pathname)) {
			const body = await readJson(request);
			if (body === TOO_LARGE) {
				return payloadTooLarge();
			}
			const redirectError = checkRedirectUris(body?.redirect_uris);
			if (redirectError) {
				return rejectMetadata(redirectError);
			}
		}
		if (method === "GET" && pathname === PUBLIC_ROUTES.authorize) {
			return guardAuthorizePage(request, env, ctx, next);
		}
		if (method === "GET" && pathname === PUBLIC_ROUTES.callback) {
			const response = await next(request, env, ctx);
			return isHtml(response)
				? withPageSecurity(response, CALLBACK_CSP)
				: response;
		}
		if (method === "POST" && pathname === PUBLIC_ROUTES.storeToken) {
			return guardStoreToken(await next(request, env, ctx));
		}
		return next(request, env, ctx);
	};
}
