import { PUBLIC_ROUTES } from "./routes";

type FetchHandler = (
	request: Request,
	env: any,
	ctx: ExecutionContext,
) => Promise<Response>;

const FRAMED_PAGES = new Set<string>([
	PUBLIC_ROUTES.authorize,
	PUBLIC_ROUTES.callback,
]);

// mcp-auth 3.0.2+ already frame-protects its consent and callback pages. This
// also covers its error responses and any upstream change. A second CSP header
// can only tighten the policy, never loosen it.
export function withFrameProtection(next: FetchHandler): FetchHandler {
	return async (request, env, ctx) => {
		const response = await next(request, env, ctx);
		let pathname: string;
		try {
			// Hono routes on the percent-decoded path, so match on it too.
			pathname = decodeURI(new URL(request.url).pathname);
		} catch {
			return response;
		}
		if (request.method.toUpperCase() !== "GET" || !FRAMED_PAGES.has(pathname)) {
			return response;
		}
		// Copy first: some responses (e.g. Response.redirect) have immutable headers.
		const framed = new Response(response.body, response);
		framed.headers.append("Content-Security-Policy", "frame-ancestors 'none'");
		framed.headers.set("X-Frame-Options", "DENY");
		return framed;
	};
}
