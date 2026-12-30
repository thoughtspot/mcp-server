import { ThoughtSpotApiError } from "../types";

// Single source of truth for ThoughtSpot's low-level token endpoints. Both the
// SDK-based client (thoughtspot-client.ts, interactive path) and the keep-warm
// Durable Object (user-token-store-server.ts, refresh-before-expiry path) mint/refresh
// tokens; this module owns the private-endpoint paths, headers, validity, and
// response shape so a change is picked up by both instead of silently drifting.

// Org-scoped token validity (24h); the keep-warm refresh re-mints it once it is
// past half its life, so it never expires under an active session.
export const ORG_TOKEN_VALIDITY_SEC = 24 * 60 * 60;

// Limit on each token request. They normally take under a second; without a limit
// a cluster that hangs would use up the time left to retry before the token expires.
export const TOKEN_REQUEST_TIMEOUT_MS = 10 * 1000;

// Working org-token mint path is /callosum/v1/v2/auth/token/fetch (the
// /callosum/v2/... path 404s); the token is nested under data.token.
const ORG_TOKEN_PATH = "/callosum/v1/v2/auth/token/fetch";
const GLOBAL_REFRESH_PATH = "/callosum/v1/session/v2/gettoken?refresh=true";

function tokenHeaders(
	bearerToken: string,
	extra?: Record<string, string>,
): Record<string, string> {
	return {
		"Content-Type": "application/json",
		Accept: "application/json",
		"user-agent": "ThoughtSpot-ts-client",
		Authorization: `Bearer ${bearerToken}`,
		...extra,
	};
}

// Token is nested under data.token on these endpoints but occasionally arrives
// top-level; accept either.
function extractToken(data: unknown): string | undefined {
	const d = data as { token?: unknown; data?: { token?: unknown } } | null;
	const token = d?.data?.token ?? d?.token;
	return typeof token === "string" ? token : undefined;
}

// Expiry (epoch ms) from a JWT's exp claim; undefined if it isn't a JWT with one.
export function jwtExpiryMs(token: string): number | undefined {
	try {
		const payload = JSON.parse(
			Buffer.from(token.split(".")[1], "base64url").toString("utf8"),
		) as { exp?: unknown };
		return typeof payload.exp === "number" ? payload.exp * 1000 : undefined;
	} catch {
		return undefined;
	}
}

async function readJsonOrThrow(
	response: Response,
	context: string,
): Promise<unknown> {
	if (!response.ok) {
		throw new ThoughtSpotApiError(
			response.status,
			context,
			await response.text(),
		);
	}
	return response.json();
}

// Mint an org-scoped token via auth/token/fetch?org_identifier=... No org header
// on the mint — the org is selected via the org_identifier query param.
export async function fetchOrgToken({
	instanceUrl,
	bearerToken,
	orgId,
	validityTimeInSec = ORG_TOKEN_VALIDITY_SEC,
}: {
	instanceUrl: string;
	bearerToken: string;
	orgId: string;
	validityTimeInSec?: number;
}): Promise<string> {
	const params = new URLSearchParams({
		validity_time_in_sec: String(validityTimeInSec),
		org_identifier: orgId,
	});
	const response = await fetch(`${instanceUrl}${ORG_TOKEN_PATH}?${params}`, {
		method: "GET",
		headers: tokenHeaders(bearerToken),
		signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
	});
	const data = await readJsonOrThrow(response, "fetchOrgToken");
	const token = extractToken(data);
	if (!token) {
		throw new Error("fetchOrgToken: no token in response");
	}
	return token;
}

// Refresh the global cluster token via gettoken?refresh=true. Returns the new
// token plus the (possibly rotated) refresh token and the new expiry: from the
// response, else from the token itself, else undefined.
export async function refreshGlobalToken({
	instanceUrl,
	globalToken,
	globalRefreshToken,
}: {
	instanceUrl: string;
	globalToken: string;
	globalRefreshToken: string;
}): Promise<{
	globalToken: string;
	globalRefreshToken: string;
	globalTokenExpiresAt?: number;
}> {
	const response = await fetch(`${instanceUrl}${GLOBAL_REFRESH_PATH}`, {
		method: "GET",
		headers: tokenHeaders(globalToken, {
			"X-Refresh-Token": globalRefreshToken,
		}),
		signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
	});
	const data = (await readJsonOrThrow(response, "refreshGlobalToken")) as {
		token?: string;
		refreshToken?: string;
		tokenExpiryDuration?: number;
		data?: {
			token?: string;
			refreshToken?: string;
			tokenExpiryDuration?: number;
		};
	};
	const token = extractToken(data);
	if (!token) {
		throw new Error("refreshGlobalToken: no token in response");
	}
	const newExpiresAt =
		data.tokenExpiryDuration ?? data.data?.tokenExpiryDuration;
	return {
		globalToken: token,
		globalRefreshToken:
			data.refreshToken ?? data.data?.refreshToken ?? globalRefreshToken,
		globalTokenExpiresAt:
			typeof newExpiresAt === "number" ? newExpiresAt : jwtExpiryMs(token),
	};
}
