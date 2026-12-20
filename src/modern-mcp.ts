import { DurableObject } from "cloudflare:workers";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
	CallToolResultSchema,
	ListToolsResultSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
	Server as ModernServer,
	createMcpHandler,
	isLegacyRequest,
} from "@modelcontextprotocol/server";
import type { BaseMCPServer, Context } from "./servers/mcp-server-base";
import type { Props } from "./utils";

/**
 * Serves protocol 2026-07-28 ("modern") MCP requests next to McpAgent, which only
 * speaks the 2025 session handshake. Claude probes with a session-less
 * `server/discover`; McpAgent rejects that with a 400 and the client falls back
 * to 2025, losing 2026-only features such as the Tasks extension.
 *
 * Modern requests carry no session, so each user gets one Durable Object
 * (ModernMcpObject) that keeps our usual MCPServer warm and runs its background
 * streams, the way a McpAgent session object does. The 2.x handler talks to
 * that server over an in-memory 1.x connection, so every existing wrapper
 * (spans, metrics, agent insights) stays in the path.
 */

export function isModernMcpEnabled(env: Record<string, unknown> | undefined) {
	return env?.MODERN_MCP_ENABLED === "true";
}

/** True when this request should go to the modern handler instead of McpAgent. */
export async function isModernRequest(request: Request): Promise<boolean> {
	if (request.method !== "POST") {
		return false;
	}
	try {
		return !(await isLegacyRequest(request));
	} catch {
		// Unreadable or malformed body: let McpAgent answer it as it does today.
		return false;
	}
}

type ServerCtor = new (ctx: Context) => BaseMCPServer;

/** Same key as BaseMCPServer.getStorageKeyHash, so it survives access-token rotation. */
export async function userObjectName(props: Props): Promise<string> {
	const keyToken = props.globalRefreshToken ?? props.accessToken;
	if (!keyToken) {
		throw new Error("A token is required to derive the user object name");
	}
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(keyToken),
	);
	return Buffer.from(new Uint8Array(digest)).toString("base64url");
}

/** Hands a modern request to the caller's per-user object. */
export async function routeModernRequest(
	request: Request,
	env: Env,
	props: Props,
): Promise<Response> {
	const ns = env.MODERN_MCP_OBJECT;
	const stub = ns.get(ns.idFromName(await userObjectName(props)));
	return stub.handle(request, props);
}

// Props that change which tools MCPServer registers or how they answer. Two
// connections with the same token but different settings get separate servers.
function settingsKey(props: Props): string {
	const {
		accessToken,
		globalRefreshToken,
		globalTokenCreatedAt,
		globalTokenExpiresAt,
		// Bearer connections stamp registrationDate with the request time.
		clientName: { registrationDate, ...client } = {} as Props["clientName"],
		...settings
	} = props;
	return JSON.stringify({ ...settings, client });
}

// A McpAgent session keeps session info for its lifetime; refresh ours on this
// schedule so role or org changes show up without a reconnect.
export const SERVER_TTL_MS = 5 * 60_000;
const MAX_SERVERS = 16;
// The 1.x client's default is 60 s; McpAgent puts no limit on a tool call.
const TOOL_CALL_TIMEOUT_MS = 5 * 60_000;

type Entry = { client: Client; context: Context; at: number };

/** One user's warm servers, one per settings set. Used by ModernMcpObject. */
export class ModernMcpServers {
	private entries = new Map<string, Promise<Entry>>();

	constructor(
		private readonly MCPServer: ServerCtor,
		private readonly env: Env,
		private readonly state?: DurableObjectState,
	) {}

	private async connect(props: Props): Promise<Entry> {
		const context: Context = { props, env: this.env, ctx: this.state };
		const server = new this.MCPServer(context);
		await server.init();
		const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
		await server.connect(serverSide);
		const client = new Client({ name: "modern-mcp-bridge", version: "0.0.1" });
		await client.connect(clientSide);
		return { client, context, at: Date.now() };
	}

	async server(props: Props): Promise<Entry> {
		const key = settingsKey(props);
		const pending = this.entries.get(key);
		const entry = pending && (await pending.catch(() => undefined));
		if (entry && Date.now() - entry.at < SERVER_TTL_MS) {
			// Same settings, possibly a rotated token: tools read props at call time.
			entry.context.props = props;
			return entry;
		}
		if (this.entries.get(key) !== pending) {
			// Another request replaced it while we waited.
			return this.server(props);
		}
		this.entries.delete(key);
		// Closing only drops the in-memory link; background streams keep running.
		void entry?.client.close();
		if (this.entries.size >= MAX_SERVERS) {
			// Map keeps insertion order, so the first key is the oldest entry.
			const oldest = this.entries.keys().next().value as string;
			void this.entries
				.get(oldest)
				?.then((e) => e.client.close())
				.catch(() => {});
			this.entries.delete(oldest);
		}
		const next = this.connect(props);
		this.entries.set(key, next);
		next.catch(() => {
			if (this.entries.get(key) === next) {
				this.entries.delete(key);
			}
		});
		return next;
	}

	async handle(request: Request, props: Props): Promise<Response> {
		if (request.headers.get("mcp-method") === "server/discover") {
			// Discovery needs no server; start loading one for the call that follows.
			const warm = this.server(props).catch(() => {});
			this.state?.waitUntil(warm);
		}
		const handler = createMcpHandler(
			() => {
				const server = new ModernServer(
					{ name: "ThoughtSpot", version: "1.0.0" },
					{ capabilities: { tools: {} } },
				);
				server.setRequestHandler("tools/list", async () => {
					const { client } = await this.server(props);
					const { tools } = await client.request(
						{ method: "tools/list", params: {} },
						ListToolsResultSchema,
					);
					// 1.x and 2.x type JSON Schema differently; the wire shape is the same.
					return { tools: tools as any };
				});
				server.setRequestHandler("tools/call", async (req) => {
					const { client } = await this.server(props);
					const { name, arguments: args } = req.params;
					return client.request(
						{ method: "tools/call", params: { name, arguments: args } },
						CallToolResultSchema,
						{ timeout: TOOL_CALL_TIMEOUT_MS },
					) as any;
				});
				return server;
			},
			{ legacy: "reject", responseMode: "json" },
		);
		try {
			return await handler.fetch(request);
		} finally {
			await handler.close();
		}
	}
}

/** Builds the per-user Durable Object class for a given MCPServer. */
export function createModernMcpObject(MCPServer: ServerCtor) {
	return class ModernMcpObject extends DurableObject<Env> {
		private readonly servers = new ModernMcpServers(
			MCPServer,
			this.env,
			this.ctx,
		);

		handle(request: Request, props: Props): Promise<Response> {
			return this.servers.handle(request, props);
		}
	};
}
