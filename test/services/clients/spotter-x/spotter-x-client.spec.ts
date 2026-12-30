import { createBearerAuthenticationConfig } from "@thoughtspot/rest-api-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	AnalystAccessDeniedError,
	AnalystNotFoundError,
} from "../../../../src/services/clients/analysts/analysts-client";
import { SpotterXAnswerAccessDeniedError } from "../../../../src/services/clients/spotter-x/spotter-x-client";
import { ThoughtSpotClient } from "../../../../src/services/clients/thoughtspot-client";
import { ThoughtSpotApiError } from "../../../../src/services/types";

// Mock the ThoughtSpot REST API SDK
vi.mock("@thoughtspot/rest-api-sdk", () => ({
	createBearerAuthenticationConfig: vi.fn(),
	ThoughtSpotRestApi: vi.fn(),
}));

// Mock fetch
global.fetch = vi.fn();

describe("spotter-x-client", () => {
	const mockInstanceUrl = "https://test.thoughtspot.com";
	const mockBearerToken = "test-token-123";
	const identity = {
		tenantId: "tenant-1",
		orgId: "42",
		userId: "user-guid-1",
	};

	let mockConfig: any;

	beforeEach(() => {
		vi.clearAllMocks();

		// Re-assign fetch as a fresh vi.fn() so mockResolvedValue/mockRejectedValue
		// are always available (vi.restoreAllMocks in afterEach would otherwise strip
		// the mock methods from the plain vi.fn() assigned at module load time).
		global.fetch = vi.fn();

		// Setup mock config
		mockConfig = {
			middleware: [],
		};

		(createBearerAuthenticationConfig as any).mockReturnValue(mockConfig);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	describe("createSpotterXConversation", () => {
		let client: any;

		beforeEach(() => {
			client = new ThoughtSpotClient({
				instanceUrl: mockInstanceUrl,
				token: mockBearerToken,
				...identity,
			}) as any;
		});

		it("should create a conversation without a data source successfully", async () => {
			(fetch as any).mockResolvedValue({
				ok: true,
				json: vi.fn().mockResolvedValue({ session: { id: "session-123" } }),
			});

			const result = await client.createSpotterXConversation({
				isSpotterDataSourceDiscoveryEnabled: true,
				isSpotterChatHistoryEnabled: true,
			});

			expect(fetch).toHaveBeenCalledWith(
				`${mockInstanceUrl}/agents/v1/agents/spotterx/sessions`,
				{
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Accept: "application/json",
						"user-agent": "ThoughtSpot-ts-client",
						Authorization: `Bearer ${mockBearerToken}`,
						"x-request-id": expect.any(String),
						"x-ba-request-origin": "mcp",
					},
					body: expect.any(String),
				},
			);

			const fetchCall = (fetch as any).mock.calls[0];
			const body = JSON.parse(fetchCall[1].body);
			expect(body.context).toBeUndefined();
			expect(body.analyst_id).toBeUndefined();
			expect(body.settings_override.map.enable_dataset_search).toBe(true);

			expect(result).toEqual({ conversation_id: "session-123" });
		});

		it("should create a conversation with a data source successfully", async () => {
			const dataSourceId = "worksheet-guid-789";

			(fetch as any).mockResolvedValue({
				ok: true,
				json: vi.fn().mockResolvedValue({ session: { id: "session-456" } }),
			});

			const result = await client.createSpotterXConversation({
				isSpotterDataSourceDiscoveryEnabled: true,
				isSpotterChatHistoryEnabled: true,
				dataSourceId,
			});

			const fetchCall = (fetch as any).mock.calls[0];
			const body = JSON.parse(fetchCall[1].body);
			expect(body.context).toEqual({ dataset_ids: [dataSourceId] });
			expect(body.settings_override.map.enable_dataset_search).toBe(false);

			expect(result).toEqual({ conversation_id: "session-456" });
		});

		it("should include correct identity and settings in the request body", async () => {
			(fetch as any).mockResolvedValue({
				ok: true,
				json: vi.fn().mockResolvedValue({ session: { id: "session-789" } }),
			});

			await client.createSpotterXConversation({
				isSpotterDataSourceDiscoveryEnabled: false,
				isSpotterChatHistoryEnabled: false,
			});

			const fetchCall = (fetch as any).mock.calls[0];
			const body = JSON.parse(fetchCall[1].body);
			expect(body).toEqual({
				user_id: "user-guid-1",
				tenant_id: "tenant-1",
				org_id: "42",
				saved: false,
				object_type: "mcp",
				labels: { client: "mcp-server" },
				settings_override: {
					map: {
						connector_tool_approvals: false,
						enable_spotql: false,
						enable_dataset_search: false,
						gen_ui_summary: false,
					},
				},
			});
		});

		it("should fall back to a top-level id in the response", async () => {
			(fetch as any).mockResolvedValue({
				ok: true,
				json: vi.fn().mockResolvedValue({ id: "session-top-level" }),
			});

			const result = await client.createSpotterXConversation({});

			expect(result).toEqual({ conversation_id: "session-top-level" });
		});

		it("should throw when the response has no session id", async () => {
			(fetch as any).mockResolvedValue({
				ok: true,
				json: vi.fn().mockResolvedValue({ session: {} }),
			});

			await expect(client.createSpotterXConversation({})).rejects.toThrow(
				"Could not extract session id from response.",
			);
		});

		it("should handle HTTP error responses", async () => {
			(fetch as any).mockResolvedValue({
				ok: false,
				status: 401,
				text: vi.fn().mockResolvedValue("Unauthorized"),
			});

			await expect(client.createSpotterXConversation({})).rejects.toMatchObject(
				{
					status: 401,
					message: "createSpotterXConversation failed with status 401",
				},
			);
		});

		it("should handle network errors", async () => {
			(fetch as any).mockRejectedValue(new Error("Network error"));

			await expect(client.createSpotterXConversation({})).rejects.toThrow(
				"Network error",
			);
		});

		it("should use correct headers", async () => {
			(fetch as any).mockResolvedValue({
				ok: true,
				json: vi.fn().mockResolvedValue({ session: { id: "session-123" } }),
			});

			// The client's org must not add the org header
			await client.createSpotterXConversation({});

			const fetchCall = (fetch as any).mock.calls[0];
			const headers = fetchCall[1].headers;
			expect(headers["Content-Type"]).toBe("application/json");
			expect(headers.Accept).toBe("application/json");
			expect(headers["user-agent"]).toBe("ThoughtSpot-ts-client");
			expect(headers.Authorization).toBe(`Bearer ${mockBearerToken}`);
			expect(headers).not.toHaveProperty("x-thoughtspot-orgs");
		});

		it("should name the MCP server as the request origin", async () => {
			(fetch as any).mockResolvedValue({
				ok: true,
				json: vi.fn().mockResolvedValue({ session: { id: "session-123" } }),
			});

			await client.createSpotterXConversation({});

			const [, init] = (fetch as any).mock.calls[0];
			expect(init.headers["x-ba-request-origin"]).toBe("mcp");
			// No downstream User-Agent known, so no origin detail
			expect(init.headers).not.toHaveProperty("x-ba-request-origin-detail");
		});

		it("should pass the downstream User-Agent verbatim as the origin detail", async () => {
			const userAgent = "Claude-User/1.0 (+https://claude.ai)";
			const clientWithUserAgent = new ThoughtSpotClient({
				instanceUrl: mockInstanceUrl,
				token: mockBearerToken,
				...identity,
				userAgent,
			}) as any;
			(fetch as any).mockResolvedValue({
				ok: true,
				json: vi.fn().mockResolvedValue({ session: { id: "session-123" } }),
			});

			await clientWithUserAgent.createSpotterXConversation({});

			const [, init] = (fetch as any).mock.calls[0];
			expect(init.headers["x-ba-request-origin"]).toBe("mcp");
			expect(init.headers["x-ba-request-origin-detail"]).toBe(userAgent);
			// Our own outbound User-Agent is unchanged
			expect(init.headers["user-agent"]).toBe("ThoughtSpot-ts-client");
		});
	});

	describe("createSpotterXAnalystSession", () => {
		let client: any;
		const analystId = "11111111-2222-3333-4444-555555555555";

		beforeEach(() => {
			client = new ThoughtSpotClient({
				instanceUrl: mockInstanceUrl,
				token: mockBearerToken,
				...identity,
			}) as any;
		});

		const okResponse = (body: unknown) => ({
			ok: true,
			json: vi.fn().mockResolvedValue(body),
		});

		const create = (saved = true) =>
			client.createSpotterXAnalystSession({ analystId, saved });

		const notFoundBody = (id: string) =>
			JSON.stringify({
				code: 5,
				message: `analyst "${id}" not found`,
				details: [
					{
						"@type": "type.googleapis.com/google.rpc.ErrorInfo",
						reason: "ANALYST_NOT_FOUND",
						domain: "agents.thoughtspot.com",
						metadata: { analyst_id: id },
					},
				],
			});

		const deniedBody = (id: string) =>
			JSON.stringify({
				code: 7,
				message: `access to analyst "${id}" denied`,
				details: [
					{
						"@type": "type.googleapis.com/google.rpc.ErrorInfo",
						reason: "ANALYST_ACCESS_DENIED",
						domain: "agents.thoughtspot.com",
						metadata: { analyst_id: id },
					},
				],
			});

		const failWith = (status: number, body: string) =>
			(fetch as any).mockResolvedValue({
				ok: false,
				status,
				text: vi.fn().mockResolvedValue(body),
			});

		it("posts the analyst id to the analyst-sessions endpoint", async () => {
			(fetch as any).mockResolvedValue(okResponse({ session: { id: "s-1" } }));

			const result = await create();

			expect(fetch).toHaveBeenCalledWith(
				`${mockInstanceUrl}/agents/v1/sessions/analyst-sessions`,
				{
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Accept: "application/json",
						"user-agent": "ThoughtSpot-ts-client",
						Authorization: `Bearer ${mockBearerToken}`,
						"x-request-id": expect.any(String),
						"x-ba-request-origin": "mcp",
					},
					body: expect.any(String),
				},
			);
			const [, init] = (fetch as any).mock.calls[0];
			expect(JSON.parse(init.body)).toEqual({
				analyst_id: analystId,
				saved: true,
				settings_override: {
					map: {
						connector_tool_approvals: false,
						enable_spotql: false,
						gen_ui_summary: false,
					},
				},
				labels: { client: "mcp-server" },
			});
			// The client's org must not add the org header
			expect(init.headers).not.toHaveProperty("x-thoughtspot-orgs");
			expect(result).toEqual({ conversation_id: "s-1" });
		});

		it("sends no origin detail when the downstream User-Agent is unknown", async () => {
			(fetch as any).mockResolvedValue(okResponse({ session: { id: "s-1" } }));

			await create();

			const [, init] = (fetch as any).mock.calls[0];
			expect(init.headers["x-ba-request-origin"]).toBe("mcp");
			expect(init.headers).not.toHaveProperty("x-ba-request-origin-detail");
		});

		it("passes the downstream User-Agent verbatim as the origin detail", async () => {
			const userAgent = "Claude-User/1.0 (+https://claude.ai)";
			const clientWithUserAgent = new ThoughtSpotClient({
				instanceUrl: mockInstanceUrl,
				token: mockBearerToken,
				...identity,
				userAgent,
			}) as any;
			(fetch as any).mockResolvedValue(okResponse({ session: { id: "s-1" } }));

			await clientWithUserAgent.createSpotterXAnalystSession({
				analystId,
				saved: true,
			});

			const [, init] = (fetch as any).mock.calls[0];
			expect(init.headers["x-ba-request-origin"]).toBe("mcp");
			expect(init.headers["x-ba-request-origin-detail"]).toBe(userAgent);
			// Our own outbound User-Agent is unchanged
			expect(init.headers["user-agent"]).toBe("ThoughtSpot-ts-client");
		});

		it("sends saved=false when chat history is disabled", async () => {
			(fetch as any).mockResolvedValue(okResponse({ session: { id: "s-1" } }));

			await create(false);

			const [, init] = (fetch as any).mock.calls[0];
			expect(JSON.parse(init.body).saved).toBe(false);
		});

		it("maps a 404 ANALYST_NOT_FOUND error code to AnalystNotFoundError", async () => {
			failWith(404, notFoundBody(analystId));

			const error = await create().catch((e: unknown) => e);

			expect(error).toBeInstanceOf(AnalystNotFoundError);
			expect(error).toBeInstanceOf(ThoughtSpotApiError);
			expect(error).toMatchObject({
				status: 404,
				message: "createSpotterXAnalystSession failed with status 404",
			});
		});

		it("maps a 403 ANALYST_ACCESS_DENIED error code to AnalystAccessDeniedError", async () => {
			failWith(403, deniedBody(analystId));

			await expect(create()).rejects.toBeInstanceOf(AnalystAccessDeniedError);
		});

		it("maps the error code even when the message differs", async () => {
			failWith(
				404,
				JSON.stringify({
					code: 5,
					message: "something else",
					details: [
						{
							"@type": "type.googleapis.com/google.rpc.ErrorInfo",
							reason: "ANALYST_NOT_FOUND",
						},
					],
				}),
			);

			await expect(create()).rejects.toBeInstanceOf(AnalystNotFoundError);
		});

		it("does not map a 404 with only the old not-found message", async () => {
			failWith(404, `analyst "${analystId}" not found`);

			const error = await create().catch((e: unknown) => e);

			expect(error).toBeInstanceOf(ThoughtSpotApiError);
			expect(error).not.toBeInstanceOf(AnalystNotFoundError);
		});

		it("does not map a 403 with only the old denied message", async () => {
			failWith(403, `access to analyst "${analystId}" denied`);

			const error = await create().catch((e: unknown) => e);

			expect(error).toBeInstanceOf(ThoughtSpotApiError);
			expect(error).not.toBeInstanceOf(AnalystAccessDeniedError);
		});

		it.each([
			[404, "Not Found"],
			[404, 'analyst "99999999-2222-3333-4444-555555555555" not found'],
			[403, "Forbidden"],
			[403, 'access to analyst "99999999-2222-3333-4444-555555555555" denied'],
			[500, `analyst "${analystId}" not found`],
			[500, notFoundBody(analystId)],
			[403, notFoundBody(analystId)],
			[404, deniedBody(analystId)],
		])("leaves %s %s as a plain ThoughtSpotApiError", async (status, body) => {
			failWith(status, body);

			const error = await create().catch((e: unknown) => e);

			expect(error).toBeInstanceOf(ThoughtSpotApiError);
			expect(error).not.toBeInstanceOf(AnalystNotFoundError);
			expect(error).not.toBeInstanceOf(AnalystAccessDeniedError);
		});

		it("falls back to a top-level id in the response", async () => {
			(fetch as any).mockResolvedValue(okResponse({ id: "s-top" }));

			expect(await create()).toEqual({ conversation_id: "s-top" });
		});
	});

	describe("sendSpotterXMessageStreaming", () => {
		let client: any;

		beforeEach(() => {
			client = new ThoughtSpotClient({
				instanceUrl: mockInstanceUrl,
				token: mockBearerToken,
				...identity,
			}) as any;
		});

		it("should send conversation message streaming successfully", async () => {
			const mockResponse = {
				ok: true,
			};

			(fetch as any).mockResolvedValue(mockResponse);

			const result = await client.sendSpotterXMessageStreaming({
				conversationId: "foo",
				message: "bar",
			});

			expect(fetch).toHaveBeenCalledWith(
				`${mockInstanceUrl}/agents/v1/agents/spotterx/sessions/foo/query?alt=sse`,
				{
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Accept: "text/event-stream",
						"user-agent": "ThoughtSpot-ts-client",
						Authorization: `Bearer ${mockBearerToken}`,
						"x-request-id": expect.any(String),
					},
					body: expect.any(String),
				},
			);

			const fetchCall = (fetch as any).mock.calls[0];
			const body = JSON.parse(fetchCall[1].body);
			expect(body).toEqual({
				input: { parts: [{ text_part: { text: "bar" } }] },
				enabled_connectors: [],
				extra_headers: {
					map: {
						"x-ba-ts-host": "test.thoughtspot.com",
					},
				},
			});

			expect(result).toEqual(mockResponse);
		});

		it("should include the liveboard BACH session as context when provided", async () => {
			(fetch as any).mockResolvedValue({ ok: true });

			await client.sendSpotterXMessageStreaming({
				conversationId: "foo",
				message: "bar",
				liveboardContext: {
					liveboardId: "lb-123",
					bachSession: { transactionId: "txn-1", generationNumber: "3" },
				},
			});

			const body = JSON.parse((fetch as any).mock.calls[0][1].body);
			expect(body.context_delta).toEqual({
				liveboard_in_context: true,
				liveboard_bach_session_map: {
					"lb-123": { sessionId: "txn-1", genNo: 3, answer_map: {} },
				},
			});
		});

		it("should encode the conversation identifier in the URL", async () => {
			(fetch as any).mockResolvedValue({ ok: true });

			await client.sendSpotterXMessageStreaming({
				conversationId: "a/b?c",
				message: "bar",
			});

			const fetchCall = (fetch as any).mock.calls[0];
			expect(fetchCall[0]).toBe(
				`${mockInstanceUrl}/agents/v1/agents/spotterx/sessions/a%2Fb%3Fc/query?alt=sse`,
			);
		});

		it("should handle fetch errors", async () => {
			const mockError = new Error("Network error");
			(fetch as any).mockRejectedValue(mockError);

			await expect(
				client.sendSpotterXMessageStreaming({
					conversationId: "foo",
					message: "bar",
				}),
			).rejects.toThrow("Network error");
		});

		it("should handle HTTP error responses", async () => {
			const mockResponse = {
				ok: false,
				status: 401,
				statusText: "Unauthorized",
				text: vi.fn().mockResolvedValue("Invalid token"),
			};

			(fetch as any).mockResolvedValue(mockResponse);

			await expect(
				client.sendSpotterXMessageStreaming({
					conversationId: "foo",
					message: "bar",
				}),
			).rejects.toMatchObject({
				status: 401,
				message: "sendSpotterXMessageStreaming failed with status 401",
			});
		});

		it("should use correct headers for send message streaming request", async () => {
			(fetch as any).mockResolvedValue({
				ok: true,
			});

			// The client's org must not add the org header
			await client.sendSpotterXMessageStreaming({
				conversationId: "foo",
				message: "bar",
			});

			const fetchCall = (fetch as any).mock.calls[0];
			const headers = fetchCall[1].headers;

			expect(headers["Content-Type"]).toBe("application/json");
			expect(headers.Accept).toBe("text/event-stream");
			expect(headers["user-agent"]).toBe("ThoughtSpot-ts-client");
			expect(headers.Authorization).toBe(`Bearer ${mockBearerToken}`);
			expect(headers).not.toHaveProperty("x-thoughtspot-orgs");
		});

		it("should generate unique request ids across consecutive calls", async () => {
			(fetch as any).mockResolvedValue({ ok: true });

			await client.sendSpotterXMessageStreaming({
				conversationId: "conv-id",
				message: "first message",
			});
			await client.sendSpotterXMessageStreaming({
				conversationId: "conv-id",
				message: "second message",
			});

			const id1 = (fetch as any).mock.calls[0][1].headers["x-request-id"];
			const id2 = (fetch as any).mock.calls[1][1].headers["x-request-id"];
			expect(id1).not.toBe(id2);
		});
	});

	describe("fetchSpotterXAnswerArtifacts", () => {
		let client: any;
		const args = { conversationId: "cx/conv-1" };

		beforeEach(() => {
			client = new ThoughtSpotClient({
				instanceUrl: mockInstanceUrl,
				token: mockBearerToken,
				...identity,
			}) as any;
		});

		it("returns the artifacts in the agent session's state", async () => {
			const artifacts = { "answer-session-1-2": { version: 1 } };
			(fetch as any).mockResolvedValue({
				ok: true,
				json: vi.fn().mockResolvedValue({ session: { state: { artifacts } } }),
			});

			expect(await client.fetchSpotterXAnswerArtifacts(args)).toEqual(
				artifacts,
			);
			const [url, init] = (fetch as any).mock.calls[0];
			expect(url).toBe(
				`${mockInstanceUrl}/agents/v1/agents/spotterx/sessions/cx%2Fconv-1`,
			);
			expect(init.method).toBe("GET");
			expect(init.headers).not.toHaveProperty("x-thoughtspot-orgs");
			expect(init.signal).toBeInstanceOf(AbortSignal);
		});

		it("returns none for a session that has no artifacts", async () => {
			(fetch as any).mockResolvedValue({
				ok: true,
				json: vi.fn().mockResolvedValue({ session: { id: "cx/conv-1" } }),
			});

			expect(await client.fetchSpotterXAnswerArtifacts(args)).toEqual({});
		});

		it("throws when the response has no session, as edits can't be ruled out", async () => {
			(fetch as any).mockResolvedValue({
				ok: true,
				json: vi.fn().mockResolvedValue({}),
			});

			await expect(client.fetchSpotterXAnswerArtifacts(args)).rejects.toThrow(
				"returned no session",
			);
		});

		const timeout = () =>
			new DOMException(
				"The operation was aborted due to timeout",
				"TimeoutError",
			);

		it.each([
			["the request", () => Promise.reject(timeout())],
			[
				"the response body",
				async () => ({ ok: true, json: () => Promise.reject(timeout()) }),
			],
		])("says what timed out when %s takes too long", async (_, respond) => {
			(fetch as any).mockImplementation(respond);

			await expect(client.fetchSpotterXAnswerArtifacts(args)).rejects.toThrow(
				"Reading the Analytics Agent session timed out after 20s",
			);
		});

		it("throws a ThoughtSpotApiError with the status on failure", async () => {
			(fetch as any).mockResolvedValue({
				ok: false,
				status: 404,
				text: vi.fn().mockResolvedValue("not found"),
			});

			await expect(
				client.fetchSpotterXAnswerArtifacts(args),
			).rejects.toMatchObject({ status: 404 });
		});
	});

	describe("fetchSpotterXAnswerRecipe", () => {
		let client: any;
		const args = {
			conversationId: "cx/conv-1",
			recipeName: "recipe-session-1-2-json",
		};

		beforeEach(() => {
			client = new ThoughtSpotClient({
				instanceUrl: mockInstanceUrl,
				token: mockBearerToken,
				...identity,
			}) as any;
		});

		it("fetches the answer's recipe artifact and decodes the base64 JSON envelope", async () => {
			const recipe = { recipe_version: "recipe.v1", title: "Größe" };
			(fetch as any).mockResolvedValue({
				ok: true,
				headers: new Headers({
					"content-type": "Application/JSON; charset=utf-8",
				}),
				json: vi.fn().mockResolvedValue({
					filename: "recipe-session-1-2-json",
					data: Buffer.from(JSON.stringify(recipe), "utf8").toString("base64"),
				}),
			});

			const result = await client.fetchSpotterXAnswerRecipe(args);

			expect(result).toEqual(recipe);
			const [url, init] = (fetch as any).mock.calls[0];
			expect(url).toBe(
				`${mockInstanceUrl}/agents/v1/sessions/cx%2Fconv-1/artifacts/recipe-session-1-2-json?category=ASSETS`,
			);
			expect(init.method).toBe("GET");
			expect(init.headers).not.toHaveProperty("x-thoughtspot-orgs");
		});

		it("reads raw bytes when the gateway does not wrap them", async () => {
			(fetch as any).mockResolvedValue({
				ok: true,
				headers: new Headers({ "content-type": "application/octet-stream" }),
				text: vi.fn().mockResolvedValue('{"recipe_version":"recipe.v1"}'),
			});

			expect(await client.fetchSpotterXAnswerRecipe(args)).toEqual({
				recipe_version: "recipe.v1",
			});
		});

		it("throws a ThoughtSpotApiError with the status on failure", async () => {
			(fetch as any).mockResolvedValue({
				ok: false,
				status: 404,
				text: vi.fn().mockResolvedValue("not found"),
			});

			await expect(
				client.fetchSpotterXAnswerRecipe(args),
			).rejects.toMatchObject({ status: 404 });
		});
	});

	describe("remintSpotterXAnswer", () => {
		let client: any;

		beforeEach(() => {
			client = new ThoughtSpotClient({
				instanceUrl: mockInstanceUrl,
				token: mockBearerToken,
				...identity,
			}) as any;
		});

		it("posts the recipe and returns the fresh session ids", async () => {
			(fetch as any).mockResolvedValue({
				ok: true,
				json: vi.fn().mockResolvedValue({
					session_id: "fresh-session",
					gen_no: 1,
					ac_state: { transaction_id: "tx-1", gen_no: 1 },
				}),
			});
			const recipe = { recipe_version: "recipe.v1", gen_no: 1 };

			const result = await client.remintSpotterXAnswer({ recipe });

			expect(result).toEqual({
				sessionIdentifier: "fresh-session",
				generationNumber: 1,
			});
			const [url, init] = (fetch as any).mock.calls[0];
			expect(url).toBe(`${mockInstanceUrl}/conversation/v2/answer/remint`);
			expect(init.method).toBe("POST");
			expect(init.headers["x-requested-by"]).toBe("ThoughtSpot");
			expect(JSON.parse(init.body)).toEqual(recipe);
		});

		it("names the MCP server as the request origin", async () => {
			(fetch as any).mockResolvedValue({
				ok: true,
				json: vi.fn().mockResolvedValue({ session_id: "s", gen_no: 1 }),
			});

			await client.remintSpotterXAnswer({ recipe: {} });

			const [, init] = (fetch as any).mock.calls[0];
			expect(init.headers["x-ba-request-origin"]).toBe("mcp");
		});

		it.each([
			{ errorCode: "WORKSHEET_NOT_FOUND", accessDenied: true },
			{ errorCode: "RELOAD_ANSWER_FAILED", accessDenied: false },
		])(
			"throws a ThoughtSpotApiError, typed as access denied only for $errorCode",
			async ({ errorCode, accessDenied }) => {
				(fetch as any).mockResolvedValue({
					ok: false,
					status: 400,
					text: vi
						.fn()
						.mockResolvedValue(JSON.stringify({ error_code: errorCode })),
				});

				const error = await client
					.remintSpotterXAnswer({ recipe: {} })
					.catch((e: unknown) => e);

				expect(error).toBeInstanceOf(ThoughtSpotApiError);
				expect(error).toMatchObject({ status: 400 });
				expect(error instanceof SpotterXAnswerAccessDeniedError).toBe(
					accessDenied,
				);
			},
		);

		it("throws when the response carries no answer session", async () => {
			(fetch as any).mockResolvedValue({
				ok: true,
				json: vi.fn().mockResolvedValue({}),
			});

			await expect(client.remintSpotterXAnswer({ recipe: {} })).rejects.toThrow(
				/no answer session/,
			);
		});
	});
});
