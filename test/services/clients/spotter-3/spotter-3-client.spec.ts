import { createBearerAuthenticationConfig } from "@thoughtspot/rest-api-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThoughtSpotClient } from "../../../../src/services/clients/thoughtspot-client";

// Mock the ThoughtSpot REST API SDK
vi.mock("@thoughtspot/rest-api-sdk", () => ({
	createBearerAuthenticationConfig: vi.fn(),
	ThoughtSpotRestApi: vi.fn(),
}));

// Mock fetch
global.fetch = vi.fn();

describe("spotter-3-client", () => {
	const mockInstanceUrl = "https://test.thoughtspot.com";
	const mockBearerToken = "test-token-123";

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

	describe("createSpotter3Conversation", () => {
		let client: any;

		beforeEach(() => {
			client = new ThoughtSpotClient({
				instanceUrl: mockInstanceUrl,
				token: mockBearerToken,
				tenantId: "",
				orgId: "",
				userId: "",
			}) as any;
		});

		it("should create an agent conversation without a data source successfully", async () => {
			const mockConversation = { conversation_id: "conv-123" };

			(fetch as any).mockResolvedValue({
				ok: true,
				json: vi.fn().mockResolvedValue(mockConversation),
			});

			const result = await client.createSpotter3Conversation({
				isSpotterDataSourceDiscoveryEnabled: true,
				isSpotterChatHistoryEnabled: false,
			});

			expect(fetch).toHaveBeenCalledWith(
				`${mockInstanceUrl}/conversation/v2/`,
				{
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Accept: "application/json",
						"user-agent": "ThoughtSpot-ts-client",
						Authorization: `Bearer ${mockBearerToken}`,
					},
					body: expect.any(String),
				},
			);

			const fetchCall = (fetch as any).mock.calls[0];
			const body = JSON.parse(fetchCall[1].body);
			expect(body.context).toEqual({ type: "empty" });
			expect(body.conv_settings.enable_search_datasets).toBe(true);
			expect(body.conv_settings.enable_auto_select_dataset).toBe(true);

			expect(result).toEqual(mockConversation);
			expect(result.conversation_id).toBe("conv-123");
		});

		it("should create an agent conversation with a data source successfully", async () => {
			const mockConversation = { conversation_id: "conv-456" };
			const dataSourceId = "worksheet-guid-789";

			(fetch as any).mockResolvedValue({
				ok: true,
				json: vi.fn().mockResolvedValue(mockConversation),
			});

			const result = await client.createSpotter3Conversation({
				isSpotterDataSourceDiscoveryEnabled: true,
				isSpotterChatHistoryEnabled: false,
				dataSourceId,
			});

			const fetchCall = (fetch as any).mock.calls[0];
			const body = JSON.parse(fetchCall[1].body);
			expect(body.context).toEqual({
				type: "worksheet",
				worksheet_context: { worksheet_id: dataSourceId },
			});
			expect(body.conv_settings.enable_search_datasets).toBe(false);
			expect(body.conv_settings.enable_auto_select_dataset).toBe(false);

			expect(result).toEqual(mockConversation);
			expect(result.conversation_id).toBe("conv-456");
		});

		it("should include correct conv_settings in the request body", async () => {
			(fetch as any).mockResolvedValue({
				ok: true,
				json: vi.fn().mockResolvedValue({ conversation_id: "conv-789" }),
			});

			await client.createSpotter3Conversation({
				isSpotterDataSourceDiscoveryEnabled: true,
				isSpotterChatHistoryEnabled: false,
			});

			const fetchCall = (fetch as any).mock.calls[0];
			const body = JSON.parse(fetchCall[1].body);
			expect(body.conv_settings).toEqual({
				enable_nls: true,
				enable_why: true,
				enable_spotql: false,
				save_chat_enabled: false,
				enable_tool_permissions: false,
				enable_search_datasets: true,
				enable_auto_select_dataset: true,
				tags: ["mcp-server"],
			});
		});

		it("should handle HTTP error responses", async () => {
			(fetch as any).mockResolvedValue({
				ok: false,
				status: 401,
				text: vi.fn().mockResolvedValue("Unauthorized"),
			});

			await expect(client.createSpotter3Conversation({})).rejects.toMatchObject(
				{
					status: 401,
					message: "createSpotter3Conversation failed with status 401",
				},
			);
		});

		it("should handle network errors", async () => {
			(fetch as any).mockRejectedValue(new Error("Network error"));

			await expect(client.createSpotter3Conversation({})).rejects.toThrow(
				"Network error",
			);
		});

		it("should use correct headers", async () => {
			(fetch as any).mockResolvedValue({
				ok: true,
				json: vi.fn().mockResolvedValue({ conversation_id: "conv-123" }),
			});

			await client.createSpotter3Conversation({});

			const fetchCall = (fetch as any).mock.calls[0];
			const headers = fetchCall[1].headers;
			expect(headers["Content-Type"]).toBe("application/json");
			expect(headers.Accept).toBe("application/json");
			expect(headers["user-agent"]).toBe("ThoughtSpot-ts-client");
			expect(headers.Authorization).toBe(`Bearer ${mockBearerToken}`);
		});
	});

	describe("sendSpotter3MessageStreaming", () => {
		let client: any;

		beforeEach(() => {
			client = new ThoughtSpotClient({
				instanceUrl: mockInstanceUrl,
				token: mockBearerToken,
				tenantId: "",
				orgId: "",
				userId: "",
			}) as any;
		});

		it("should send conversation message streaming successfully", async () => {
			const mockResponse = {
				ok: true,
			};

			(fetch as any).mockResolvedValue(mockResponse);
			const originalMathRandom = Math.random;
			const mockMathRandom = vi.fn().mockReturnValue(0.123456789);
			const mathObject = Math as typeof Math & { random: typeof Math.random };
			mathObject.random = mockMathRandom;

			try {
				const result = await client.sendSpotter3MessageStreaming({
					conversationId: "foo",
					message: "bar",
				});

				expect(fetch).toHaveBeenCalledWith(
					`${mockInstanceUrl}/conversation/v2/foo/query`,
					{
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							Accept: "text/event-stream",
							"user-agent": "ThoughtSpot-ts-client",
							Authorization: `Bearer ${mockBearerToken}`,
						},
						body: expect.any(String),
					},
				);

				const fetchCall = (fetch as any).mock.calls[0];
				const body = JSON.parse(fetchCall[1].body);
				expect(body.mode).toBe("spotter");
				expect(body.id).toEqual(expect.any(String));
				expect(body.messages).toEqual([
					{
						type: "text",
						id: expect.any(String),
						value: "bar",
					},
				]);

				expect(result).toEqual(mockResponse);
			} finally {
				mathObject.random = originalMathRandom;
			}
		});

		it("should handle fetch errors", async () => {
			const mockError = new Error("Network error");
			(fetch as any).mockRejectedValue(mockError);

			await expect(
				client.sendSpotter3MessageStreaming({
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
				client.sendSpotter3MessageStreaming({
					conversationId: "foo",
					message: "bar",
				}),
			).rejects.toMatchObject({
				status: 401,
				message: "sendSpotter3MessageStreaming failed with status 401",
			});
		});

		it("should use correct headers for send agent conversation message streaming request", async () => {
			(fetch as any).mockResolvedValue({
				ok: true,
			});
			const originalMathRandom = Math.random;
			const mathObject = Math as typeof Math & { random: typeof Math.random };
			mathObject.random = vi.fn().mockReturnValue(0.123456789);

			try {
				await client.sendSpotter3MessageStreaming({
					conversationId: "foo",
					message: "bar",
				});

				const fetchCall = (fetch as any).mock.calls[0];
				const headers = fetchCall[1].headers;

				expect(headers["Content-Type"]).toBe("application/json");
				expect(headers.Accept).toBe("text/event-stream");
				expect(headers["user-agent"]).toBe("ThoughtSpot-ts-client");
				expect(headers.Authorization).toBe(`Bearer ${mockBearerToken}`);
			} finally {
				mathObject.random = originalMathRandom;
			}
		});

		it("should generate id with exactly 12 characters using custom alphabet", async () => {
			(fetch as any).mockResolvedValue({ ok: true });

			await client.sendSpotter3MessageStreaming({
				conversationId: "conv-id",
				message: "test message",
			});

			const body = JSON.parse((fetch as any).mock.calls[0][1].body);
			expect(body.id).toHaveLength(12);
		});

		it("should generate id using only allowed custom alphabet characters", async () => {
			(fetch as any).mockResolvedValue({ ok: true });

			await client.sendSpotter3MessageStreaming({
				conversationId: "conv-id",
				message: "test message",
			});

			const body = JSON.parse((fetch as any).mock.calls[0][1].body);
			const allowedChars = /^[_\-0-9a-zA-Z]+$/;
			expect(body.id).toMatch(allowedChars);
		});

		it("should generate unique ids across consecutive calls to avoid collisions", async () => {
			(fetch as any).mockResolvedValue({ ok: true });

			await client.sendSpotter3MessageStreaming({
				conversationId: "conv-id",
				message: "first message",
			});
			await client.sendSpotter3MessageStreaming({
				conversationId: "conv-id",
				message: "second message",
			});

			const id1 = JSON.parse((fetch as any).mock.calls[0][1].body).id;
			const id2 = JSON.parse((fetch as any).mock.calls[1][1].body).id;
			expect(id1).not.toBe(id2);
		});
	});

	describe("fetchSpotter3EditedMessageIds", () => {
		let client: any;

		beforeEach(() => {
			client = new ThoughtSpotClient({
				instanceUrl: mockInstanceUrl,
				token: mockBearerToken,
				tenantId: "",
				orgId: "",
				userId: "",
			}) as any;
		});

		it("returns the messages with more than one version, wherever they sit", async () => {
			(fetch as any).mockResolvedValue({
				ok: true,
				json: vi.fn().mockResolvedValue({
					nodes: {
						messages: [{ id: "user-1", versions: [{}] }],
						children: [
							{
								messages: [
									{ id: "edited", versions: [{}, {}] },
									{ id: "original", versions: [{}] },
								],
								children: [
									{ messages: [{ id: "deep-edit", versions: [{}, {}, {}] }] },
								],
							},
						],
					},
				}),
			});

			const result = await client.fetchSpotter3EditedMessageIds({
				conversationId: "conv/1",
			});

			expect([...result].sort()).toEqual(["deep-edit", "edited"]);
			const [url, init] = (fetch as any).mock.calls[0];
			expect(url).toBe(`${mockInstanceUrl}/conversation/v2/conv%2F1`);
			expect(init.method).toBe("GET");
			expect(init.headers["x-requested-by"]).toBe("ThoughtSpot");
		});

		it("stops at a fixed depth instead of overflowing the stack", async () => {
			let deep: unknown = { id: "too-deep", versions: [{}, {}] };
			for (let i = 0; i < 100000; i++) deep = { child: deep };
			(fetch as any).mockResolvedValue({
				ok: true,
				json: vi.fn().mockResolvedValue({
					messages: [{ id: "edited", versions: [{}, {}] }],
					nodes: deep,
				}),
			});

			const result = await client.fetchSpotter3EditedMessageIds({
				conversationId: "c",
			});

			expect([...result]).toEqual(["edited"]);
		});

		it("throws a ThoughtSpotApiError with the status on failure", async () => {
			(fetch as any).mockResolvedValue({
				ok: false,
				status: 404,
				text: vi.fn().mockResolvedValue("not found"),
			});

			await expect(
				client.fetchSpotter3EditedMessageIds({ conversationId: "c" }),
			).rejects.toMatchObject({ status: 404 });
		});
	});

	describe("loadSpotter3Answer", () => {
		let client: any;

		beforeEach(() => {
			client = new ThoughtSpotClient({
				instanceUrl: mockInstanceUrl,
				token: mockBearerToken,
				tenantId: "",
				orgId: "",
				userId: "",
			}) as any;
		});

		it("loads the answer again and returns its fresh session ids", async () => {
			(fetch as any).mockResolvedValue({
				ok: true,
				json: vi.fn().mockResolvedValue({
					answer: { session_identifier: "fresh-session", generation_number: 2 },
				}),
			});

			const result = await client.loadSpotter3Answer({
				conversationId: "conv/1",
				messageId: "msg-1",
			});

			expect(result).toEqual({
				sessionIdentifier: "fresh-session",
				generationNumber: 2,
			});
			const [url, init] = (fetch as any).mock.calls[0];
			expect(url).toBe(
				`${mockInstanceUrl}/conversation/v2/conv%2F1/message/msg-1/load/public`,
			);
			expect(init.method).toBe("POST");
			expect(init.headers["x-requested-by"]).toBe("ThoughtSpot");
			expect(JSON.parse(init.body)).toEqual({ type: "TS_ANSWER" });
		});

		it("throws a ThoughtSpotApiError with the status on failure", async () => {
			(fetch as any).mockResolvedValue({
				ok: false,
				status: 404,
				text: vi.fn().mockResolvedValue("not found"),
			});

			await expect(
				client.loadSpotter3Answer({ conversationId: "c", messageId: "m" }),
			).rejects.toMatchObject({ status: 404 });
		});

		it("throws when the response carries no answer session", async () => {
			(fetch as any).mockResolvedValue({
				ok: true,
				json: vi.fn().mockResolvedValue({}),
			});

			await expect(
				client.loadSpotter3Answer({ conversationId: "c", messageId: "m" }),
			).rejects.toThrow(/no answer session/);
		});
	});

	describe("fetchSpotter3ConversationFiles", () => {
		let client: any;

		beforeEach(() => {
			client = new ThoughtSpotClient({
				instanceUrl: mockInstanceUrl,
				token: mockBearerToken,
				tenantId: "",
				orgId: "",
				userId: "",
			}) as any;
		});

		it("returns the files listed on the conversation", async () => {
			(fetch as any).mockResolvedValue({
				ok: true,
				json: vi.fn().mockResolvedValue({
					code_execution_files: {
						f1: { ts_file_id: "f1", display_name: "a.csv", expired: false },
						bad: "not a file",
					},
				}),
			});

			const files = await client.fetchSpotter3ConversationFiles({
				conversationId: "conv/1",
			});

			expect(files).toEqual([
				{ ts_file_id: "f1", display_name: "a.csv", expired: false },
			]);
			const [url, init] = (fetch as any).mock.calls[0];
			expect(url).toBe(`${mockInstanceUrl}/conversation/v2/conv%2F1`);
			expect(init.method ?? "GET").toBe("GET");
		});

		it("returns no files when the conversation lists none", async () => {
			(fetch as any).mockResolvedValue({
				ok: true,
				json: vi.fn().mockResolvedValue({}),
			});

			await expect(
				client.fetchSpotter3ConversationFiles({ conversationId: "c" }),
			).resolves.toEqual([]);
		});

		it("throws when the conversation cannot be read", async () => {
			(fetch as any).mockResolvedValue({
				ok: false,
				status: 404,
				text: vi.fn().mockResolvedValue("not found"),
			});

			await expect(
				client.fetchSpotter3ConversationFiles({ conversationId: "c" }),
			).rejects.toThrow();
		});
	});
});
