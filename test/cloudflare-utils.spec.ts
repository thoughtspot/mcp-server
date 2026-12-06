import { describe, expect, it, vi } from "vitest";

// Override the global setup mocks so Agent.serve is not replaced
vi.mock("agents/mcp", () => {
	const mockServerFetch = vi.fn();
	const mockServer = { fetch: mockServerFetch };
	return {
		McpAgent: class MockMcpAgent {
			static serve = vi.fn(() => ({ ...mockServer, fetch: mockServerFetch }));
			static serveSSE = vi.fn(() => ({
				...mockServer,
				fetch: mockServerFetch,
			}));
			async init() {}
		},
	};
});

vi.mock("@microlabs/otel-cf-workers", () => ({
	instrumentDO: (cls: any) => cls,
	ResolveConfigFn: vi.fn(),
}));

const callOrder: string[] = [];
vi.mock("../src/agent-insights", () => ({
	installAgentInsights: vi.fn(async () => {
		callOrder.push("installAgentInsights");
		return false;
	}),
}));

import { McpAgent } from "agents/mcp";
import { installAgentInsights } from "../src/agent-insights";
import { instrumentedMCPServer } from "../src/cloudflare-utils";

class MockMCPServer {
	constructor(public ctx: any) {}
	async init() {}
}

function getServeResult() {
	const mockConfig = vi.fn();
	const InstrumentedClass = instrumentedMCPServer(
		MockMCPServer as any,
		mockConfig,
	);
	return InstrumentedClass.serve("/mcp");
}

describe("instrumentedMCPServer serve()", () => {
	it("blocks DELETE requests from openai-mcp user-agent with 403", async () => {
		const server = getServeResult();

		const request = new Request("https://example.com/mcp", {
			method: "DELETE",
			headers: { "user-agent": "openai-mcp/1.0" },
		});

		const response = await server.fetch(request, {}, {} as ExecutionContext);

		expect(response.status).toBe(403);
		expect(vi.mocked(McpAgent.serve as any).mock.results[0]).toBeDefined();
	});

	it("passes through non-DELETE requests to the underlying fetch", async () => {
		const upstreamResponse = new Response("ok", { status: 200 });
		const upstreamFetch = vi.fn().mockResolvedValue(upstreamResponse);
		vi.mocked(McpAgent.serve as any).mockReturnValueOnce({
			fetch: upstreamFetch,
		});

		const server = getServeResult();

		const request = new Request("https://example.com/mcp", { method: "POST" });
		const env = {};
		const ctx = {} as ExecutionContext;

		const response = await server.fetch(request, env, ctx);

		expect(upstreamFetch).toHaveBeenCalledWith(request, env, ctx);
		expect(response.status).toBe(200);
	});

	it("passes through DELETE requests from non-openai-mcp user-agents", async () => {
		const upstreamResponse = new Response("ok", { status: 200 });
		const upstreamFetch = vi.fn().mockResolvedValue(upstreamResponse);
		vi.mocked(McpAgent.serve as any).mockReturnValueOnce({
			fetch: upstreamFetch,
		});

		const server = getServeResult();

		const request = new Request("https://example.com/mcp", {
			method: "DELETE",
			headers: { "user-agent": "curl/7.0" },
		});

		const response = await server.fetch(request, {}, {} as ExecutionContext);

		expect(upstreamFetch).toHaveBeenCalled();
		expect(response.status).toBe(200);
	});

	it("passes through DELETE requests with no user-agent header", async () => {
		const upstreamResponse = new Response("ok", { status: 200 });
		const upstreamFetch = vi.fn().mockResolvedValue(upstreamResponse);
		vi.mocked(McpAgent.serve as any).mockReturnValueOnce({
			fetch: upstreamFetch,
		});

		const server = getServeResult();

		const request = new Request("https://example.com/mcp", {
			method: "DELETE",
		});

		const response = await server.fetch(request, {}, {} as ExecutionContext);

		expect(upstreamFetch).toHaveBeenCalled();
		expect(response.status).toBe(200);
	});
});

describe("instrumentedMCPServer serve() - CLUSTER_URL_BLOCKLIST", () => {
	it("blocks request with 403 when instanceUrl matches a blocklist entry", async () => {
		const server = getServeResult();

		const request = new Request("https://example.com/mcp", { method: "POST" });
		const env = {
			CLUSTER_URL_BLOCKLIST: "blocked.thoughtspot.com,other.example.com",
		};
		const ctx = {
			props: { instanceUrl: "https://blocked.thoughtspot.com/callosum" },
		} as any;

		const response = await server.fetch(request, env, ctx);

		expect(response.status).toBe(403);
		expect(await response.text()).toContain("not permitted to connect");
	});

	it("blocks request when instanceUrl partially matches a blocklist entry", async () => {
		const server = getServeResult();

		const request = new Request("https://example.com/mcp", { method: "POST" });
		const env = { CLUSTER_URL_BLOCKLIST: "blocked.thoughtspot.com" };
		const ctx = {
			props: { instanceUrl: "https://blocked.thoughtspot.com" },
		} as any;

		const response = await server.fetch(request, env, ctx);

		expect(response.status).toBe(403);
	});

	it("passes through when instanceUrl does not match any blocklist entry", async () => {
		const upstreamResponse = new Response("ok", { status: 200 });
		const upstreamFetch = vi.fn().mockResolvedValue(upstreamResponse);
		vi.mocked(McpAgent.serve as any).mockReturnValueOnce({
			fetch: upstreamFetch,
		});

		const server = getServeResult();

		const request = new Request("https://example.com/mcp", { method: "POST" });
		const env = {
			CLUSTER_URL_BLOCKLIST: "blocked.thoughtspot.com,other.example.com",
		};
		const ctx = {
			props: { instanceUrl: "https://allowed.thoughtspot.com" },
		} as any;

		const response = await server.fetch(request, env, ctx);

		expect(upstreamFetch).toHaveBeenCalledWith(request, env, ctx);
		expect(response.status).toBe(200);
	});

	it("passes through when CLUSTER_URL_BLOCKLIST is not set", async () => {
		const upstreamResponse = new Response("ok", { status: 200 });
		const upstreamFetch = vi.fn().mockResolvedValue(upstreamResponse);
		vi.mocked(McpAgent.serve as any).mockReturnValueOnce({
			fetch: upstreamFetch,
		});

		const server = getServeResult();

		const request = new Request("https://example.com/mcp", { method: "POST" });
		const env = {};
		const ctx = {
			props: { instanceUrl: "https://any.thoughtspot.com" },
		} as any;

		const response = await server.fetch(request, env, ctx);

		expect(upstreamFetch).toHaveBeenCalledWith(request, env, ctx);
		expect(response.status).toBe(200);
	});

	it("passes through when instanceUrl is undefined", async () => {
		const upstreamResponse = new Response("ok", { status: 200 });
		const upstreamFetch = vi.fn().mockResolvedValue(upstreamResponse);
		vi.mocked(McpAgent.serve as any).mockReturnValueOnce({
			fetch: upstreamFetch,
		});

		const server = getServeResult();

		const request = new Request("https://example.com/mcp", { method: "POST" });
		const env = { CLUSTER_URL_BLOCKLIST: "blocked.thoughtspot.com" };
		const ctx = { props: {} } as any;

		const response = await server.fetch(request, env, ctx);

		expect(upstreamFetch).toHaveBeenCalledWith(request, env, ctx);
		expect(response.status).toBe(200);
	});

	it.each([
		["a trailing comma", "blocked.thoughtspot.com,"],
		["empty entries and whitespace", " , blocked.thoughtspot.com , ,"],
		["only commas", ",,"],
	])(
		"ignores %s instead of blocking every instance",
		async (_label, blocklist) => {
			const upstreamFetch = vi
				.fn()
				.mockResolvedValue(new Response("ok", { status: 200 }));
			vi.mocked(McpAgent.serve as any).mockReturnValueOnce({
				fetch: upstreamFetch,
			});

			const server = getServeResult();
			const request = new Request("https://example.com/mcp", {
				method: "POST",
			});
			const env = { CLUSTER_URL_BLOCKLIST: blocklist };
			const ctx = {
				props: { instanceUrl: "https://allowed.thoughtspot.com" },
			} as any;

			const response = await server.fetch(request, env, ctx);

			expect(upstreamFetch).toHaveBeenCalledWith(request, env, ctx);
			expect(response.status).toBe(200);
		},
	);

	it("still blocks a listed instance when entries have surrounding whitespace", async () => {
		const server = getServeResult();
		const response = await server.fetch(
			new Request("https://example.com/mcp", { method: "POST" }),
			{
				CLUSTER_URL_BLOCKLIST: " other.example.com , blocked.thoughtspot.com ,",
			},
			{ props: { instanceUrl: "https://blocked.thoughtspot.com" } } as any,
		);

		expect(response.status).toBe(403);
		expect(await response.text()).toContain(
			"This instance is not permitted to connect",
		);
	});

	it("passes through when blocklist is an empty string", async () => {
		const upstreamResponse = new Response("ok", { status: 200 });
		const upstreamFetch = vi.fn().mockResolvedValue(upstreamResponse);
		vi.mocked(McpAgent.serve as any).mockReturnValueOnce({
			fetch: upstreamFetch,
		});

		const server = getServeResult();

		const request = new Request("https://example.com/mcp", { method: "POST" });
		const env = { CLUSTER_URL_BLOCKLIST: "" };
		const ctx = {
			props: { instanceUrl: "https://any.thoughtspot.com" },
		} as any;

		const response = await server.fetch(request, env, ctx);

		expect(upstreamFetch).toHaveBeenCalledWith(request, env, ctx);
		expect(response.status).toBe(200);
	});
});

describe("instrumentedMCPServer - INSTANCE_ALLOWLIST_BY_HOST", () => {
	const RESTRICTED_HOST = "test-champ.thoughtspot.app";
	const CHAMPAGNE = "https://champagne.thoughtspotstaging.cloud";
	const env = {
		INSTANCE_ALLOWLIST_BY_HOST: JSON.stringify({
			[RESTRICTED_HOST]: [
				CHAMPAGNE,
				"https://champagne-master-aws.thoughtspotstaging.cloud",
			],
		}),
	};

	function getSseServeResult() {
		const InstrumentedClass = instrumentedMCPServer(
			MockMCPServer as any,
			vi.fn(),
		);
		return InstrumentedClass.serveSSE("/sse");
	}

	it.each([
		["serve", "/mcp"],
		["serveSSE", "/sse"],
	])(
		"%s rejects a disallowed instance on a restricted host with 403",
		async (method, path) => {
			const server =
				method === "serve" ? getServeResult() : getSseServeResult();
			const response = await server.fetch(
				new Request(`https://${RESTRICTED_HOST}${path}`, { method: "POST" }),
				env,
				{ props: { instanceUrl: "https://other.thoughtspot.cloud" } } as any,
			);

			expect(response.status).toBe(403);
			expect(await response.text()).toContain("not permitted");
		},
	);

	it.each([
		["serve", "/mcp"],
		["serveSSE", "/sse"],
	])(
		"%s passes an allowed instance through on a restricted host",
		async (method, path) => {
			const upstreamFetch = vi
				.fn()
				.mockResolvedValue(new Response("ok", { status: 200 }));
			vi.mocked(
				(method === "serve" ? McpAgent.serve : McpAgent.serveSSE) as any,
			).mockReturnValueOnce({ fetch: upstreamFetch });

			const server =
				method === "serve" ? getServeResult() : getSseServeResult();
			const request = new Request(`https://${RESTRICTED_HOST}${path}`, {
				method: "POST",
			});
			const ctx = { props: { instanceUrl: CHAMPAGNE } } as any;
			const response = await server.fetch(request, env, ctx);

			expect(upstreamFetch).toHaveBeenCalledWith(request, env, ctx);
			expect(response.status).toBe(200);
		},
	);

	it("passes any instance through on an unrestricted host", async () => {
		const upstreamFetch = vi
			.fn()
			.mockResolvedValue(new Response("ok", { status: 200 }));
		vi.mocked(McpAgent.serve as any).mockReturnValueOnce({
			fetch: upstreamFetch,
		});

		const server = getServeResult();
		const response = await server.fetch(
			new Request("https://test-sb.thoughtspot.app/token/mcp", {
				method: "POST",
			}),
			env,
			{ props: { instanceUrl: "https://other.thoughtspot.cloud" } } as any,
		);

		expect(upstreamFetch).toHaveBeenCalled();
		expect(response.status).toBe(200);
	});

	it("serveSSE still applies the instance blocklist", async () => {
		const server = getSseServeResult();
		const response = await server.fetch(
			new Request("https://example.com/sse"),
			{ CLUSTER_URL_BLOCKLIST: "blocked.thoughtspot.com" },
			{ props: { instanceUrl: "https://blocked.thoughtspot.com" } } as any,
		);

		expect(response.status).toBe(403);
	});
});

describe("instrumentedMCPServer init()", () => {
	it("offers the session to agent insights before the server registers its handlers", async () => {
		callOrder.length = 0;
		class OrderedServer {
			constructor(public ctx: any) {}
			async init() {
				callOrder.push("server.init");
			}
			getCachedSessionInfo() {
				return { userGUID: "user-1" };
			}
		}
		const Agent = instrumentedMCPServer(OrderedServer as any, vi.fn());
		const agent = new Agent({} as any, {} as any) as any;
		const env = { AGENT_INSIGHTS_CLUSTERS: "{}" };
		agent.env = env;
		agent.props = { instanceUrl: "https://team1.thoughtspot.cloud" };

		await agent.init();

		expect(installAgentInsights).toHaveBeenCalledWith(
			agent.server,
			env,
			"https://team1.thoughtspot.cloud",
			expect.any(Function),
		);
		const sessionInfo = vi.mocked(installAgentInsights).mock.calls[0][3];
		expect(sessionInfo?.()).toEqual({ userGUID: "user-1" });
		expect(callOrder).toEqual(["installAgentInsights", "server.init"]);
	});
});
