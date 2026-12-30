import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
	CallToolRequestSchema,
	ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import {
	ModernMcpServers,
	isModernMcpEnabled,
	isModernRequest,
	userObjectName,
} from "../src/modern-mcp";

const MODERN_META = {
	"io.modelcontextprotocol/protocolVersion": "2026-07-28",
	"io.modelcontextprotocol/clientCapabilities": {},
};

function modernPost(method: string, params: Record<string, unknown> = {}) {
	const headers: Record<string, string> = {
		"content-type": "application/json",
		accept: "application/json, text/event-stream",
		"mcp-protocol-version": "2026-07-28",
		"mcp-method": method,
	};
	if (typeof params.name === "string") {
		headers["mcp-name"] = params.name;
	}
	return new Request("https://mcp.test/mcp", {
		method: "POST",
		headers,
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method,
			params: { ...params, _meta: MODERN_META },
		}),
	});
}

function legacyInitialize() {
	return new Request("https://mcp.test/mcp", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 0,
			method: "initialize",
			params: {
				protocolVersion: "2025-11-25",
				capabilities: {},
				clientInfo: { name: "t", version: "0" },
			},
		}),
	});
}

// Stands in for MCPServer: same 1.x Server base and the Context it is built with.
class FakeServer extends Server {
	static inits = 0;
	constructor(private readonly ctx: { props: { accessToken: string } }) {
		super({ name: "fake", version: "0" }, { capabilities: { tools: {} } });
		this.setRequestHandler(ListToolsRequestSchema, async () => ({
			tools: ["check_connectivity", "send_session_message"].map((name) => ({
				name,
				inputSchema: { type: "object" as const },
			})),
		}));
		// Echo the token the tool would call ThoughtSpot with.
		this.setRequestHandler(CallToolRequestSchema, async (req) => ({
			content: [
				{
					type: "text",
					text: `ran ${req.params.name} as ${this.ctx.props.accessToken}`,
				},
			],
		}));
	}
	async init() {
		FakeServer.inits++;
	}
}

const PROPS = { accessToken: "tok-a", instanceUrl: "https://ts.test" } as any;
const newServers = () => new ModernMcpServers(FakeServer as any, {} as Env);
const shared = newServers();
const call = (req: Request, props = PROPS, servers = shared) =>
	servers.handle(req, props);
const text = async (res: Response) =>
	((await res.json()) as any).result.content[0].text as string;
const ping = () => modernPost("tools/call", { name: "check_connectivity" });

describe("modern MCP routing", () => {
	it("is off unless MODERN_MCP_ENABLED is the string true", () => {
		expect(isModernMcpEnabled(undefined)).toBe(false);
		expect(isModernMcpEnabled({ MODERN_MCP_ENABLED: "false" })).toBe(false);
		expect(isModernMcpEnabled({ MODERN_MCP_ENABLED: "true" })).toBe(true);
	});

	it("sends 2026-07-28 posts to the modern handler and everything else to McpAgent", async () => {
		expect(await isModernRequest(modernPost("server/discover"))).toBe(true);
		expect(await isModernRequest(legacyInitialize())).toBe(false);
		expect(await isModernRequest(new Request("https://mcp.test/mcp"))).toBe(
			false,
		);
		expect(
			await isModernRequest(
				new Request("https://mcp.test/mcp", { method: "POST", body: "{" }),
			),
		).toBe(false);
	});

	it("names the user object by refresh token, so rotation keeps the same object", async () => {
		const a = { ...PROPS, accessToken: "x1", globalRefreshToken: "r" };
		const b = { ...PROPS, accessToken: "x2", globalRefreshToken: "r" };
		expect(await userObjectName(a)).toBe(await userObjectName(b));
		expect(await userObjectName({ ...PROPS, accessToken: "x1" })).not.toBe(
			await userObjectName({ ...PROPS, accessToken: "x2" }),
		);
	});
});

describe("per-user modern servers", () => {
	it("answers server/discover with 2026-07-28", async () => {
		const res = await call(modernPost("server/discover"));
		expect(res.status).toBe(200);
		const body: any = await res.json();
		expect(body.result.supportedVersions).toContain("2026-07-28");
		expect(body.result.capabilities.tools).toBeDefined();
	});

	it("lists every tool the server registers", async () => {
		const body: any = await (await call(modernPost("tools/list"))).json();
		expect(body.result.tools.map((t: any) => t.name)).toEqual([
			"check_connectivity",
			"send_session_message",
		]);
	});

	it("runs any tool through the existing server", async () => {
		const res = await call(
			modernPost("tools/call", { name: "send_session_message" }),
		);
		expect(await text(res)).toBe("ran send_session_message as tok-a");
	});

	it("initialises one server per settings set and reuses it", async () => {
		const servers = newServers();
		const before = FakeServer.inits;
		await call(ping(), PROPS, servers);
		await call(ping(), PROPS, servers);
		expect(FakeServer.inits - before).toBe(1);

		// Bearer clients get a fresh registrationDate per request; that's not a new setting.
		await call(
			ping(),
			{ ...PROPS, clientName: { clientId: "c", registrationDate: Date.now() } },
			servers,
		);
		await call(
			ping(),
			{ ...PROPS, clientName: { clientId: "c", registrationDate: 1 } },
			servers,
		);
		expect(FakeServer.inits - before).toBe(2);

		await call(ping(), { ...PROPS, suppressIframes: true }, servers);
		expect(FakeServer.inits - before).toBe(3);
	});

	it("uses the latest token after rotation without a new server", async () => {
		const servers = newServers();
		const before = FakeServer.inits;
		await call(ping(), PROPS, servers);
		const res = await call(ping(), { ...PROPS, accessToken: "tok-b" }, servers);
		expect(await text(res)).toBe("ran check_connectivity as tok-b");
		expect(FakeServer.inits - before).toBe(1);
	});

	it("shares one server between concurrent first requests", async () => {
		const servers = newServers();
		const before = FakeServer.inits;
		await Promise.all([
			call(ping(), PROPS, servers),
			call(ping(), PROPS, servers),
		]);
		expect(FakeServer.inits - before).toBe(1);
	});
});
