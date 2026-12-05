import { SpanStatusCode, context, trace } from "@opentelemetry/api";
import { connect } from "mcp-testing-kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MixpanelTracker } from "../../src/metrics/mixpanel/mixpanel";
import { ANALYTICS_ENGINE_SCHEMA_VERSION } from "../../src/metrics/runtime/analytics-engine-sink";
import { METRIC_NAMES } from "../../src/metrics/runtime/metric-types";
import { NOOP_METRICS_RECORDER } from "../../src/metrics/runtime/metrics-recorder";
import { MCPServer, displayFileName } from "../../src/servers/mcp-server";
import { SpotterXAnswerAccessDeniedError } from "../../src/services/clients/spotter-x/spotter-x-client";
import * as thoughtspotClient from "../../src/services/clients/thoughtspot-client";
import { ThoughtSpotService } from "../../src/services/thoughtspot-service";
import {
	SpotterResponseFormat,
	ThoughtSpotApiError,
} from "../../src/services/types";
import { fakeFileDownloadNamespace } from "../helpers/fake-file-download-namespace";
import { makeRequest } from "./helpers";

// Mock the MixpanelTracker
vi.mock("../../src/metrics/mixpanel/mixpanel", () => ({
	MixpanelTracker: vi.fn().mockImplementation(() => ({
		track: vi.fn(),
	})),
}));

describe("MCP Server", () => {
	let server: MCPServer;
	let mockProps: any;

	beforeEach(() => {
		// Reset all mocks
		vi.clearAllMocks();

		// Remove service mocks - using real service with mocked client

		// Mock the ThoughtSpotClient constructor
		vi.spyOn(thoughtspotClient, "ThoughtSpotClient").mockReturnValue({
			getSessionInfo: vi.fn().mockResolvedValue({
				clusterId: "test-cluster-123",
				clusterName: "test-cluster",
				releaseVersion: "10.13.0.cl-110",
				userGUID: "test-user-123",
				configInfo: {
					mixpanelConfig: {
						devSdkKey: "test-dev-token",
						prodSdkKey: "test-prod-token",
						production: false,
					},
					selfClusterName: "test-cluster",
					selfClusterId: "test-cluster-123",
					enableSpotterDataSourceDiscovery: true,
				},
				userName: "test-user",
				currentOrgId: "test-org",
				privileges: ["DATADOWNLOADING", "DATAMANAGEMENT"],
			}),
			searchMetadata: vi.fn().mockResolvedValue([
				{
					metadata_header: {
						id: "ds-123",
						name: "Sales Data",
						description: "Sales data for the current year",
						type: "WORKSHEET",
						aiAnswerGenerationDisabled: false,
					},
				},
				{
					metadata_header: {
						id: "ds-456",
						name: "Customer Data",
						description: "Customer information and demographics",
						type: "WORKSHEET",
						aiAnswerGenerationDisabled: false,
					},
				},
			]),
			queryGetDecomposedQuery: vi.fn().mockResolvedValue({
				decomposedQueryResponse: {
					decomposedQueries: [
						{
							query: "What is the total revenue?",
							worksheetId: "ds-123",
						},
						{
							query: "How many customers do we have?",
							worksheetId: "ds-456",
						},
					],
				},
			}),
			singleAnswer: vi.fn().mockResolvedValue({
				session_identifier: "session-123",
				generation_number: 1,
			}),
			exportAnswerReport: vi.fn().mockResolvedValue({
				text: vi.fn().mockResolvedValue("The total revenue is $1,000,000"),
			}),
			fetchSpotter3EditedMessageIds: vi.fn().mockResolvedValue(new Set()),
			loadSpotter3Answer: vi.fn().mockResolvedValue({
				sessionIdentifier: "session-fresh",
				generationNumber: 5,
			}),
			fetchSpotterXAnswerRecipe: vi
				.fn()
				.mockResolvedValue({ recipe_version: "recipe.v1" }),
			remintSpotterXAnswer: vi.fn().mockResolvedValue({
				sessionIdentifier: "session-reminted",
				generationNumber: 7,
			}),
			exportUnsavedAnswerTML: vi.fn().mockResolvedValue({
				answer: {
					name: "Test Answer",
				},
			}),
			getAnswerSession: vi.fn().mockResolvedValue({
				sessionId: "session-123",
				genNo: 1,
				acSession: {
					sessionId: "acSession-123",
					genNo: 1,
				},
			}),
			importMetadataTML: vi.fn().mockResolvedValue([
				{
					response: {
						header: {
							id_guid: "liveboard-123",
						},
					},
				},
			]),
			searchObjects: vi.fn().mockResolvedValue({
				results: [
					{
						object_id: "answer-123",
						title: "Sales by Region",
						type: "ANSWER",
						author_name: "test-user",
						description: "Revenue broken down by region",
						tags: [],
						last_modified: "2023-11-14T22:13:20.000Z",
						verified: true,
						external_link:
							"https://test.thoughtspot.cloud/#/saved-answer/answer-123",
						query: "sales by region",
						confidence: 0.95,
					},
					{
						object_id: "liveboard-456",
						title: "Sales Overview",
						type: "LIVEBOARD",
						author_name: "test-user",
						description: "Overview of sales metrics",
						tags: [],
						last_modified: "2023-11-14T22:13:21.000Z",
						verified: false,
						external_link:
							"https://test.thoughtspot.cloud/#/insights/pinboard/liveboard-456",
						query: null,
						confidence: 0.82,
					},
				],
				next_cursor: null,
			}),
			getData: vi.fn().mockResolvedValue({
				data: [
					{
						viz_id: undefined,
						columns: ["Region", "Revenue"],
						data_rows: [["East", "1200000"]],
						total_row_count: 1,
					},
				],
			}),
			instanceUrl: "https://test.thoughtspot.cloud",
		} as any);

		// Mock props with correct structure
		mockProps = {
			instanceUrl: "https://test.thoughtspot.cloud",
			accessToken: "test-access-token",
			clientName: {
				clientId: "test-client-id",
				clientName: "test-client",
				registrationDate: Date.now(),
			},
		};

		server = new MCPServer({
			props: mockProps,
			env: {} as any,
		});
	});

	describe("Initialization", () => {
		it("should initialize successfully with valid props", async () => {
			await expect(server.init()).resolves.not.toThrow();
		});

		it("should track initialization event", async () => {
			await server.init();
			expect(MixpanelTracker).toHaveBeenCalledWith(
				// The raw session info response, passed through unmodified
				expect.objectContaining({
					releaseVersion: "10.13.0.cl-110",
					userGUID: "test-user-123",
					userName: "test-user",
					currentOrgId: "test-org",
					privileges: ["DATADOWNLOADING", "DATAMANAGEMENT"],
					configInfo: {
						mixpanelConfig: {
							devSdkKey: "test-dev-token",
							prodSdkKey: "test-prod-token",
							production: false,
						},
						selfClusterName: "test-cluster",
						selfClusterId: "test-cluster-123",
						enableSpotterDataSourceDiscovery: true,
					},
				}),
				{
					clientId: "test-client-id",
					clientName: "test-client",
					registrationDate: expect.any(Number),
				},
			);
		});
	});

	describe("List Tools", () => {
		it("should return all available tools", async () => {
			await server.init();
			const { listTools } = connect(server);

			const result = await listTools();

			// Latest version: 13 tools (6 non-OAuth base + 4 model tools + get_data + 2 dashboard tools)
			expect(result.tools).toHaveLength(13);
			expect(result.tools?.map((t) => t.name)).toEqual([
				"check_connectivity",
				"search_objects",
				"create_analysis_session",
				"send_session_message",
				"get_session_updates",
				"create_dashboard",
				"create_model_session",
				"send_model_message",
				"get_model_updates",
				"finalize_model",
				"get_data",
				"modify_dashboard",
				"get_dashboard_status",
			]);
		});

		it("should include correct tool descriptions", async () => {
			await server.init();
			const { listTools } = connect(server);

			const result = await listTools();

			const connectivityTool = result.tools?.find(
				(t) => t.name === "check_connectivity",
			);
			expect(connectivityTool?.description).toMatch(
				/ping tool to test connectivity and authentication/i,
			);

			const sessionTool = result.tools?.find(
				(t) => t.name === "create_analysis_session",
			);
			expect(sessionTool).toBeDefined();

			const dashboardTool = result.tools?.find(
				(t) => t.name === "create_dashboard",
			);
			expect(dashboardTool?.description).toMatch(
				/create a dashboard, organise it, and save it/i,
			);
			// The description must not leak the internal agent's name, or a calling agent starts
			// trying to decide between overlapping tools.
			expect(dashboardTool?.description).not.toMatch(/spotterviz/i);

			const modifyTool = result.tools?.find(
				(t) => t.name === "modify_dashboard",
			);
			expect(modifyTool?.description).toMatch(/change an existing dashboard/i);
			expect(modifyTool?.description).not.toMatch(/spotterviz/i);
		});

		it("keeps dashboard tool descriptions free of imperatives and stale tool names", async () => {
			await server.init();
			const { listTools } = connect(server);

			const tools = (await listTools()).tools ?? [];
			const dashboardTools = tools.filter((t) =>
				[
					"create_dashboard",
					"modify_dashboard",
					"get_dashboard_status",
				].includes(t.name),
			);
			expect(dashboardTools).toHaveLength(3);
			for (const tool of dashboardTools) {
				const text = JSON.stringify(tool);
				expect(tool.description).not.toMatch(/\bmust\b/i);
				expect(text).not.toContain("get_data_source_suggestions");
			}
		});

		it("should return 13 tools regardless of enableSpotterDataSourceDiscovery when using latest", async () => {
			// Mock the ThoughtSpotClient constructor with enableSpotterDataSourceDiscovery set to false
			vi.spyOn(thoughtspotClient, "ThoughtSpotClient").mockReturnValue({
				getSessionInfo: vi.fn().mockResolvedValue({
					clusterId: "test-cluster-123",
					clusterName: "test-cluster",
					releaseVersion: "10.13.0.cl-110",
					userGUID: "test-user-123",
					configInfo: {
						mixpanelConfig: {
							devSdkKey: "test-dev-token",
							prodSdkKey: "test-prod-token",
							production: false,
						},
						selfClusterName: "test-cluster",
						selfClusterId: "test-cluster-123",
						enableSpotterDataSourceDiscovery: false,
					},
					userName: "test-user",
					currentOrgId: "test-org",
					privileges: ["DATADOWNLOADING", "DATAMANAGEMENT"],
				}),
				searchMetadata: vi.fn().mockResolvedValue([]),
				instanceUrl: "https://test.thoughtspot.cloud",
			} as any);

			// Create a new server instance to pick up the new mock
			const testServer = new MCPServer({ props: mockProps, env: {} as any });
			await testServer.init();
			const { listTools } = connect(testServer);

			const result = await listTools();

			// No tool in this set is a datasource discovery tool, so filtering has no effect
			expect(result.tools).toHaveLength(13);
			expect(result.tools?.map((t) => t.name)).toEqual([
				"check_connectivity",
				"search_objects",
				"create_analysis_session",
				"send_session_message",
				"get_session_updates",
				"create_dashboard",
				"create_model_session",
				"send_model_message",
				"get_model_updates",
				"finalize_model",
				"get_data",
				"modify_dashboard",
				"get_dashboard_status",
			]);
		});

		it.each([
			{ apiVersion: "beta", isSpotterXEnabled: true, expectSpotterX: true },
			{ apiVersion: "beta", isSpotterXEnabled: false, expectSpotterX: false },
			{
				apiVersion: undefined,
				isSpotterXEnabled: true,
				expectSpotterX: false,
			},
		])(
			"uses SpotterX send_session_message=$expectSpotterX for apiVersion=$apiVersion, isSpotterXEnabled=$isSpotterXEnabled",
			async ({ apiVersion, isSpotterXEnabled, expectSpotterX }) => {
				const testServer = new MCPServer({
					props: { ...mockProps, apiVersion },
					env: {} as any,
				});
				await testServer.init();
				(testServer as any).sessionInfo.configInfo.isSpotterXEnabled =
					isSpotterXEnabled;
				const { listTools } = connect(testServer);

				const tools = (await listTools()).tools ?? [];
				const messageTools = tools.filter(
					(t) => t.name === "send_session_message",
				);
				// Swapped in place, never duplicated or dropped
				expect(messageTools).toHaveLength(1);
				expect(tools.map((t) => t.name).indexOf("send_session_message")).toBe(
					3,
				);
				// The beta version adds get_file.
				expect(tools).toHaveLength(apiVersion === "beta" ? 14 : 13);

				const [messageTool] = messageTools;
				const properties = (messageTool.inputSchema as any).properties;
				expect(properties).toHaveProperty("analytical_session_id");
				expect(properties).toHaveProperty("message");
				if (expectSpotterX) {
					expect(properties).toHaveProperty("dashboard_id");
					expect(messageTool.description).toMatch(
						/in the context of a dashboard/i,
					);
				} else {
					expect(properties).not.toHaveProperty("dashboard_id");
					expect(messageTool.description).not.toMatch(
						/in the context of a dashboard/i,
					);
				}

				// create_analysis_session never takes a dashboard
				const sessionTool = tools.find(
					(t) => t.name === "create_analysis_session",
				);
				expect((sessionTool?.inputSchema as any).properties).not.toHaveProperty(
					"dashboard_id",
				);
			},
		);

		it("hides get_data when the user lacks the data-download privilege", async () => {
			await server.init();
			(server as any).sessionInfo.privileges = [];
			const { listTools } = connect(server);

			const names = (await listTools()).tools?.map((t) => t.name) ?? [];
			expect(names).not.toContain("get_data");
			// Other tools are unaffected.
			expect(names).toContain("search_objects");
		});

		it("hides get_data (fails closed) when session info is unavailable", async () => {
			// getSessionInfo fails at init AND the listTools ensureSessionInfo
			// refetch, so sessionInfo never loads and the gate stays closed.
			vi.spyOn(thoughtspotClient, "ThoughtSpotClient").mockReturnValue({
				getSessionInfo: vi.fn().mockRejectedValue(new Error("unauthorized")),
				instanceUrl: "https://test.thoughtspot.cloud",
			} as any);

			const testServer = new MCPServer({ props: mockProps, env: {} as any });
			await testServer.init();
			expect((testServer as any).sessionInfo).toBeUndefined();
			const { listTools } = connect(testServer);

			const names = (await listTools()).tools?.map((t) => t.name) ?? [];
			expect(names).not.toContain("get_data");
		});
	});

	describe("Data modeling privilege gate", () => {
		const BASE_TOOLS = [
			"check_connectivity",
			"search_objects",
			"create_analysis_session",
			"send_session_message",
			"get_session_updates",
			"create_dashboard",
		];
		// The dashboard designer tools are appended after everything else in the latest version.
		const DASHBOARD_DESIGNER_TOOLS = [
			"modify_dashboard",
			"get_dashboard_status",
		];
		const V2_TOOLS = [...BASE_TOOLS, ...DASHBOARD_DESIGNER_TOOLS];
		// Base tools plus get_data, i.e. what a user with the data-download privilege
		// (but no data-modeling privilege) sees.
		const BASE_TOOLS_WITH_DOWNLOAD = [
			...BASE_TOOLS,
			"get_data",
			...DASHBOARD_DESIGNER_TOOLS,
		];
		const MODEL_TOOLS = [
			"create_model_session",
			"send_model_message",
			"get_model_updates",
			"finalize_model",
		];

		// A server whose session info reports exactly these privileges.
		async function serverWithPrivileges(privileges: unknown) {
			vi.spyOn(thoughtspotClient, "ThoughtSpotClient").mockReturnValue({
				getSessionInfo: vi.fn().mockResolvedValue({
					clusterId: "test-cluster-123",
					clusterName: "test-cluster",
					releaseVersion: "10.13.0.cl-110",
					userGUID: "test-user-123",
					configInfo: {
						mixpanelConfig: {
							devSdkKey: "test-dev-token",
							prodSdkKey: "test-prod-token",
							production: false,
						},
						selfClusterName: "test-cluster",
						selfClusterId: "test-cluster-123",
						enableSpotterDataSourceDiscovery: true,
					},
					userName: "test-user",
					currentOrgId: "test-org",
					privileges,
				}),
				searchMetadata: vi.fn().mockResolvedValue([]),
				instanceUrl: "https://test.thoughtspot.cloud",
			} as any);

			const testServer = new MCPServer({ props: mockProps, env: {} as any });
			await testServer.init();
			return testServer;
		}

		it("hides the model tools from a user who cannot manage data models", async () => {
			const testServer = await serverWithPrivileges(["DATADOWNLOADING"]);
			const { listTools } = connect(testServer);

			const result = await listTools();

			expect(result.tools?.map((t) => t.name)).toEqual(
				BASE_TOOLS_WITH_DOWNLOAD,
			);
		});

		it.each([
			["DATAMANAGEMENT"],
			["CAN_MANAGE_WORKSHEET_VIEWS_TABLES"],
			["ADMINISTRATION"],
		])("offers the model tools to a user with %s", async (privilege) => {
			const testServer = await serverWithPrivileges([
				"DATADOWNLOADING",
				privilege,
			]);
			const { listTools } = connect(testServer);

			const result = await listTools();

			expect(result.tools?.map((t) => t.name)).toEqual([
				...BASE_TOOLS,
				...MODEL_TOOLS,
				"get_data",
				...DASHBOARD_DESIGNER_TOOLS,
			]);
		});

		it("fails closed when the privilege list is missing or unusable", async () => {
			const testServer = await serverWithPrivileges(undefined);
			const { listTools } = connect(testServer);

			const result = await listTools();

			expect(result.tools?.map((t) => t.name)).toEqual(V2_TOOLS);
		});

		it.each(MODEL_TOOLS)(
			"rejects a %s call from a user without the privilege",
			async (toolName) => {
				// A client's cached tool list can still offer these after a privilege change.
				const testServer = await serverWithPrivileges([]);
				const { callTool } = connect(testServer);

				const result = await callTool(toolName, {
					model_session_id: "session-1",
					message: "build a model",
				});

				expect(result.isError).toBe(true);
				expect((result.content as any[])[0].text).toContain(
					"do not have permission to create or edit data models",
				);
			},
		);

		it("lets a privileged user through the call-path gate", async () => {
			const testServer = await serverWithPrivileges(["DATAMANAGEMENT"]);
			const { callTool } = connect(testServer);

			// No connection or model given, so this stops at the tool's own validation — proving the
			// privilege gate let it through rather than short-circuiting on permissions.
			const result = await callTool("create_model_session", {});

			expect(result.isError).toBe(true);
			expect((result.content as any[])[0].text).toContain(
				"should ask the user which",
			);
		});
	});

	describe("Ping Tool", () => {
		it("should return error when not authenticated", async () => {
			const unauthenticatedServer = new MCPServer({
				props: {
					instanceUrl: "",
					accessToken: "",
					clientName: {
						clientId: "test-client-id",
						clientName: "test-client",
						registrationDate: Date.now(),
					},
				},
				env: {} as any,
			});
			await unauthenticatedServer.init();

			const { callTool } = connect(unauthenticatedServer);
			const result = await callTool("ping", {});

			expect(result.isError).toBe(true);
			expect((result.content as any[])[0].text).toBe(
				"ERROR: Not authenticated",
			);
		});

		it("should return success when authenticated", async () => {
			await server.init();
			const { callTool } = connect(server);

			const result = await callTool("ping", {});

			expect(result.isError).toBeUndefined();
			expect((result.content as any[])[0].text).toBe("Pong");
		});

		it("writes tenant-scoped tool metrics without blocking the tool response", async () => {
			const analyticsDataset = {
				writeDataPoint: vi.fn(),
			};
			const waitUntilPromises: Promise<void>[] = [];
			const metricsServer = new MCPServer({
				props: {
					...mockProps,
					apiVersion: "2025-03-01",
					apiRequestedVersion: "2025-03-01",
					apiVersionMode: "pinned",
				},
				env: {
					METRICS_SINK_MODE: "analytics_engine",
					ANALYTICS: analyticsDataset,
				} as any,
				ctx: {
					waitUntil(promise: Promise<void>) {
						waitUntilPromises.push(promise);
					},
				} as any,
			});
			await metricsServer.init();
			const { callTool } = connect(metricsServer);
			const result = await callTool("ping", {});

			expect(result.isError).toBeUndefined();
			expect(waitUntilPromises).toHaveLength(1);

			await Promise.all(waitUntilPromises);

			const dataPoints = analyticsDataset.writeDataPoint.mock.calls.map(
				([dataPoint]) => dataPoint,
			);
			const toolCallCounter = dataPoints.find(
				(dataPoint) => dataPoint.blobs?.[2] === METRIC_NAMES.toolCallsTotal,
			);
			const toolDuration = dataPoints.find(
				(dataPoint) => dataPoint.blobs?.[2] === METRIC_NAMES.toolDurationMs,
			);

			expect(toolCallCounter).toEqual(
				expect.objectContaining({
					indexes: ["test-cluster-123"],
					blobs: expect.arrayContaining([
						ANALYTICS_ENGINE_SCHEMA_VERSION,
						"tool",
						METRIC_NAMES.toolCallsTotal,
						"test-cluster-123",
						"test-user-123",
						"ping",
						"success",
						"backwards-compatibility-default",
						"pinned",
						"2025-01-01",
						"2025-03-01",
					]),
				}),
			);
			expect(toolDuration).toEqual(
				expect.objectContaining({
					indexes: ["test-cluster-123"],
					blobs: expect.arrayContaining([
						ANALYTICS_ENGINE_SCHEMA_VERSION,
						"tool",
						METRIC_NAMES.toolDurationMs,
						"test-cluster-123",
						"test-user-123",
					]),
				}),
			);
		});
	});

	describe("Check Connectivity Tool", () => {
		it("should return error when not authenticated", async () => {
			const unauthenticatedServer = new MCPServer({
				props: {
					instanceUrl: "",
					accessToken: "",
					clientName: {
						clientId: "test-client-id",
						clientName: "test-client",
						registrationDate: Date.now(),
					},
				},
				env: {} as any,
			});
			await unauthenticatedServer.init();

			const { callTool } = connect(unauthenticatedServer);
			const result = await callTool("check_connectivity", {});

			expect(result.isError).toBe(true);
			expect((result.content as any[])[0].text).toBe(
				"ERROR: Access token or instance URL not valid",
			);
		});

		it("should return success when authenticated", async () => {
			await server.init();
			const { callTool } = connect(server);

			const result = await callTool("check_connectivity", {});

			expect(result.isError).toBeUndefined();
			expect((result.content as any[])[0].text).toBe('{"success":true}');
		});
	});

	describe("Search Objects Tool", () => {
		it("should return matching objects for a search term", async () => {
			await server.init();
			const { callTool } = connect(server);

			const result = await callTool("search_objects", { query: "sales" });

			expect(result.isError).toBeUndefined();
			const structured = result.structuredContent as any;
			expect(structured.next_cursor).toBeNull();
			const objects = structured.results;
			expect(objects).toHaveLength(2);
			expect(objects[0]).toMatchObject({
				object_id: "answer-123",
				title: "Sales by Region",
				type: "ANSWER",
				author_name: "test-user",
				verified: true,
				external_link:
					"https://test.thoughtspot.cloud/#/saved-answer/answer-123",
			});
			expect(objects[1].object_id).toBe("liveboard-456");
		});

		it("should pass the documented params through to the client", async () => {
			await server.init();
			const { callTool } = connect(server);

			const client = new thoughtspotClient.ThoughtSpotClient({
				instanceUrl: "https://test.thoughtspot.cloud",
				token: "test-access-token",
				tenantId: "",
				orgId: "",
				userId: "",
			});

			await callTool("search_objects", {
				query: "sales",
				types: ["LIVEBOARD"],
				author_name: "alice",
				tag: "Finance",
				modified_since: 1700000000000,
				verified_only: true,
				limit: 25,
				cursor: "50",
			});

			// Tool input `author_name` maps to the internal `owner` search param.
			expect((client as any).searchObjects).toHaveBeenCalledWith(
				expect.objectContaining({
					query: "sales",
					types: ["LIVEBOARD"],
					owner: "alice",
					tag: "Finance",
					modifiedSince: 1700000000000,
					verifiedOnly: true,
					limit: 25,
					cursor: "50",
				}),
			);
		});

		it("should return an error response when the search fails", async () => {
			vi.spyOn(
				ThoughtSpotService.prototype,
				"searchObjects",
			).mockRejectedValueOnce(new Error("upstream boom"));

			await server.init();
			const { callTool } = connect(server);

			const result = await callTool("search_objects", { query: "sales" });

			expect(result.isError).toBe(true);
			// Surfaces the upstream error message so the failure is actionable.
			expect((result.content as any[])[0].text).toMatch(
				/Failed to search objects: upstream boom/,
			);
		});
	});

	describe("Fetch Data Tool", () => {
		it("should return the object's data shaped to its type", async () => {
			await server.init();
			const { callTool } = connect(server);

			const result = await callTool("get_data", {
				object_id: "answer-123",
				object_type: "ANSWER",
			});

			expect(result.isError).toBeUndefined();
			const structured = result.structuredContent as any;
			expect(structured.data).toHaveLength(1);
			expect(structured.data[0].columns).toEqual(["Region", "Revenue"]);
		});

		it("should pass object_id and max_rows through to the client", async () => {
			await server.init();
			const { callTool } = connect(server);

			const client = new thoughtspotClient.ThoughtSpotClient({
				instanceUrl: "https://test.thoughtspot.cloud",
				token: "test-access-token",
				tenantId: "",
				orgId: "",
				userId: "",
			});

			await callTool("get_data", {
				object_id: "answer-123",
				object_type: "ANSWER",
				max_rows: 50,
			});

			expect((client as any).getData).toHaveBeenCalledWith(
				expect.objectContaining({
					objectId: "answer-123",
					objectType: "ANSWER",
					maxRows: 50,
				}),
			);
		});

		it("should return an error response when the fetch fails", async () => {
			vi.spyOn(ThoughtSpotService.prototype, "getData").mockRejectedValueOnce(
				new Error("upstream boom"),
			);

			await server.init();
			const { callTool } = connect(server);

			const result = await callTool("get_data", {
				object_id: "answer-123",
				object_type: "ANSWER",
			});

			expect(result.isError).toBe(true);
			// Surfaces the upstream error message so the failure is actionable.
			expect((result.content as any[])[0].text).toMatch(
				/Failed to fetch object data: upstream boom/,
			);
		});

		it("returns a forbidden error when the user lacks the data-download privilege", async () => {
			await server.init();
			(server as any).sessionInfo.privileges = [];
			const { callTool } = connect(server);

			const result = await callTool("get_data", {
				object_id: "answer-123",
			});

			expect(result.isError).toBe(true);
			expect((result.content as any[])[0].text).toMatch(
				/do not have permission to download data/i,
			);
		});
	});

	describe("get_file", () => {
		const fileIdFor = (tsFileId: string) =>
			JSON.stringify({
				source: "spotter3",
				conversation_id: "conv-1",
				ts_file_id: tsFileId,
			});
		const fileId = fileIdFor("load_time_20261119_SgGd.csv");

		const mockClient = () =>
			new thoughtspotClient.ThoughtSpotClient({
				instanceUrl: "https://test.thoughtspot.cloud",
				token: "test-access-token",
				tenantId: "",
				orgId: "",
				userId: "",
			}) as any;

		const toolNames = async () => {
			const { listTools } = connect(server);
			return (await listTools()).tools.map((tool: any) => tool.name);
		};

		// get_file is released in the beta API version only.
		beforeEach(() => {
			mockProps.apiVersion = "beta";
			mockClient().downloadSpotter3File = vi.fn();
		});

		// Session updates announce files only to a client that can call get_file.
		it.each([
			{ name: "beta version with the privilege", expected: true },
			{ name: "latest version", apiVersion: undefined, expected: false },
			{ name: "no data-download privilege", privileges: [], expected: false },
			{ name: "raw session updates", raw: true, expected: true },
		])(
			"send_session_message includes files=$expected for $name",
			async ({ expected, ...overrides }) => {
				if ("apiVersion" in overrides) {
					mockProps.apiVersion = overrides.apiVersion;
				}
				if (overrides.raw) {
					mockProps.enableRawSessionUpdates = true;
				}
				vi.spyOn(server as any, "getStorageService").mockReturnValue({
					initializeConversation: vi.fn().mockResolvedValue(undefined),
					appendMessages: vi.fn().mockResolvedValue(undefined),
				});
				const send = vi
					.spyOn(ThoughtSpotService.prototype, "sendSpotter3MessageStreaming")
					.mockResolvedValue(undefined);
				await server.init();
				if (overrides.privileges) {
					(server as any).sessionInfo.privileges = overrides.privileges;
				}
				const { callTool } = connect(server);

				await callTool("send_session_message", {
					analytical_session_id: "conv-1",
					message: "Export load times as a CSV",
				});

				expect(send).toHaveBeenCalledWith(
					"conv-1",
					"Export load times as a CSV",
					overrides.raw
						? SpotterResponseFormat.RAW
						: SpotterResponseFormat.SIMPLIFIED,
					expect.any(Function),
					undefined,
					false,
					expected,
				);
			},
		);

		it("tells the model to give the user the download link instead of reading the file", async () => {
			await server.init();
			const { listTools } = connect(server);
			const { tools } = await listTools();
			const getFile = tools.find((tool: any) => tool.name === "get_file");
			const update = (
				tools.find((tool: any) => tool.name === "get_session_updates") as any
			).outputSchema.properties.session_updates.items.properties;

			expect(getFile?.description).toMatch(
				/call this with `as_file: true` and give them the `download_link`/,
			);
			expect(update.file_download_url.description).toMatch(
				/call `get_file` with `as_file: true`/,
			);
		});

		it.each([
			[
				"total_sales_by_region_20261205_034133_nGS5.csv",
				"total_sales_by_region.csv",
			],
			["regional_sales_20261205_031726_M_Jr.csv", "regional_sales.csv"],
			["report.pdf", "report.pdf"],
		])("names %s as %s", (tsFileId, name) => {
			expect(displayFileName(tsFileId)).toBe(name);
		});

		it("is listed in the beta API version", async () => {
			await server.init();
			expect(await toolNames()).toContain("get_file");
		});

		it("is not listed in the latest API version", async () => {
			mockProps.apiVersion = undefined;
			await server.init();
			expect(await toolNames()).not.toContain("get_file");
		});

		it("is not listed when the user lacks the data-download privilege", async () => {
			await server.init();
			(server as any).sessionInfo.privileges = [];
			expect(await toolNames()).not.toContain("get_file");
		});

		it("is listed and callable with raw session updates", async () => {
			mockProps.enableRawSessionUpdates = true;
			mockClient().downloadSpotter3File.mockResolvedValueOnce(
				new Response("region,revenue\nwest,10\n"),
			);
			await server.init();
			const { tools } = await (server as any).listTools();
			expect(tools.map((tool: any) => tool.name)).toContain("get_file");
			const rawUpdates = tools.find(
				(tool: any) => tool.name === "get_session_updates",
			);
			expect(rawUpdates.description).toMatch(/Pass it verbatim to `get_file`/);
			const { callTool } = connect(server);

			const result = await callTool("get_file", { file_id: fileId });

			expect(result.isError).toBeUndefined();
			expect(result.structuredContent).toMatchObject({
				file_type: "csv",
				columns: ["region", "revenue"],
				data_rows: [["west", "10"]],
			});
		});

		// The tool cannot work in this case, so it is neither listed nor callable.
		it.each([
			{
				name: "an API version without the tool",
				setup: () => {
					mockProps.apiVersion = "2026-10-02";
				},
			},
		])("is hidden and refused with $name", async ({ setup }) => {
			await server.init();
			setup();
			// Listed directly: the test connection carries one request.
			const { tools } = await (server as any).listTools();
			expect(tools.map((tool: any) => tool.name)).not.toContain("get_file");
			const { callTool } = connect(server);

			const result = await callTool("get_file", { file_id: fileId });

			expect(result.isError).toBe(true);
			expect((result.content as any[])[0].text).toMatch(
				/not available for this connection/,
			);
			expect(mockClient().downloadSpotter3File).not.toHaveBeenCalled();
		});

		it("refuses a direct call when the user lacks the data-download privilege", async () => {
			await server.init();
			(server as any).sessionInfo.privileges = [];
			const { callTool } = connect(server);

			const result = await callTool("get_file", { file_id: fileId });

			expect(result.isError).toBe(true);
			expect((result.content as any[])[0].text).toMatch(
				/do not have permission to download files/i,
			);
			expect(mockClient().downloadSpotter3File).not.toHaveBeenCalled();
		});

		it("returns a CSV file as rows capped by max_rows", async () => {
			mockClient().downloadSpotter3File.mockResolvedValueOnce(
				new Response("Cluster,Load time\nA,1.2\nB,3.4\nC,5.6\n"),
			);
			await server.init();
			const { callTool } = connect(server);

			const result = await callTool("get_file", {
				file_id: fileId,
				max_rows: 2,
			});

			expect(result.isError).toBeUndefined();
			expect(mockClient().downloadSpotter3File).toHaveBeenCalledWith({
				conversationId: "conv-1",
				tsFileId: "load_time_20261119_SgGd.csv",
			});
			expect(result.structuredContent).toEqual({
				file_id: fileId,
				file_type: "csv",
				columns: ["Cluster", "Load time"],
				data_rows: [
					["A", "1.2"],
					["B", "3.4"],
				],
				total_row_count: 3,
				truncated: true,
			});
		});

		it("reports a CSV file returned whole as not truncated", async () => {
			mockClient().downloadSpotter3File.mockResolvedValueOnce(
				new Response("Cluster\nA\n"),
			);
			await server.init();
			const { callTool } = connect(server);

			const result = await callTool("get_file", { file_id: fileId });

			expect(result.structuredContent).toMatchObject({
				data_rows: [["A"]],
				total_row_count: 1,
				truncated: false,
			});
		});

		describe("SpotterX files", () => {
			const spotterXFileId = (tsFileId: string, version?: number) =>
				JSON.stringify({
					source: "spotterx",
					conversation_id: "session-1",
					ts_file_id: tsFileId,
					...(version !== undefined && { version }),
				});

			// Files this user was shown, as the conversation storage records them.
			let knownFiles: string[];
			let getFiles: ReturnType<typeof vi.fn>;

			beforeEach(() => {
				const client = mockClient();
				client.downloadSpotterXFile = vi.fn();
				client.tenantId = "tenant-1";
				client.orgId = "42";
				client.userId = "user-1";
				knownFiles = ["q3-revenue.csv", "chart.png"];
				getFiles = vi.fn(async () => knownFiles);
				vi.spyOn(server as any, "getStorageService").mockResolvedValue({
					getFiles,
				});
			});

			it("refuses a file this user was not shown, without downloading it", async () => {
				await server.init();
				const { callTool } = connect(server);

				const result = await callTool("get_file", {
					file_id: spotterXFileId("someone-elses.csv"),
				});

				expect(getFiles).toHaveBeenCalledWith("session-1");
				expect(result.isError).toBe(true);
				expect((result.content as any[])[0].text).toMatch(
					/not found in your analytical sessions/,
				);
				expect(mockClient().downloadSpotterXFile).not.toHaveBeenCalled();
			});

			it("refuses a file from a session with no record", async () => {
				knownFiles = [];
				await server.init();
				const { callTool } = connect(server);

				const result = await callTool("get_file", {
					file_id: spotterXFileId("q3-revenue.csv"),
				});

				expect(result.isError).toBe(true);
				expect(mockClient().downloadSpotterXFile).not.toHaveBeenCalled();
			});

			it("send_session_message announces files on a SpotterX session", async () => {
				vi.spyOn(server as any, "getStorageService").mockReturnValue({
					initializeConversation: vi.fn().mockResolvedValue(undefined),
					appendMessages: vi.fn().mockResolvedValue(undefined),
				});
				const send = vi
					.spyOn(ThoughtSpotService.prototype, "sendSpotterXMessageStreaming")
					.mockResolvedValue(undefined);
				await server.init();
				(server as any).sessionInfo.configInfo.isSpotterXEnabled = true;
				const { callTool } = connect(server);

				await callTool("send_session_message", {
					analytical_session_id: "session-1",
					message: "Export revenue as a CSV",
				});

				expect(send).toHaveBeenCalledWith(
					"session-1",
					"Export revenue as a CSV",
					SpotterResponseFormat.SIMPLIFIED,
					expect.any(Function),
					undefined,
					false,
					// No dashboard context
					undefined,
					true,
				);
			});

			it("is listed for SpotterX sessions", async () => {
				await server.init();
				(server as any).sessionInfo.configInfo.isSpotterXEnabled = true;
				expect(await toolNames()).toContain("get_file");
			});

			it("fetches the artifact from SpotterX, pinned to its version", async () => {
				mockClient().downloadSpotterXFile.mockResolvedValueOnce(
					new Response("Region,Revenue\nEast,100\n"),
				);
				await server.init();
				const { callTool } = connect(server);
				const id = spotterXFileId("q3-revenue.csv", 2);

				const result = await callTool("get_file", { file_id: id });

				expect(mockClient().downloadSpotterXFile).toHaveBeenCalledWith({
					conversationId: "session-1",
					filename: "q3-revenue.csv",
					version: 2,
				});
				expect(mockClient().downloadSpotter3File).not.toHaveBeenCalled();
				expect(result.structuredContent).toEqual({
					file_id: id,
					file_type: "csv",
					columns: ["Region", "Revenue"],
					data_rows: [["East", "100"]],
					total_row_count: 1,
					truncated: false,
				});
			});

			it("reads a file the gateway returns in a JSON envelope", async () => {
				mockClient().downloadSpotterXFile.mockResolvedValueOnce(
					new Response(
						JSON.stringify({
							filename: "chart.png",
							mime_type: "image/png",
							data: btoa("png-bytes"),
						}),
						{ headers: { "content-type": "application/json" } },
					),
				);
				await server.init();
				const { callTool } = connect(server);

				const result = await callTool("get_file", {
					file_id: spotterXFileId("chart.png"),
				});

				expect(mockClient().downloadSpotterXFile).toHaveBeenCalledWith(
					expect.objectContaining({ version: undefined }),
				);
				expect((result.content as any[])[1]).toEqual({
					type: "image",
					mimeType: "image/png",
					data: btoa("png-bytes"),
				});
			});

			it("maps an upstream 404 to a clear error", async () => {
				mockClient().downloadSpotterXFile.mockRejectedValueOnce(
					new ThoughtSpotApiError(404, "downloadSpotterXFile", "Not Found"),
				);
				await server.init();
				const { callTool } = connect(server);

				const result = await callTool("get_file", {
					file_id: spotterXFileId("q3-revenue.csv"),
				});

				expect(result.isError).toBe(true);
				expect((result.content as any[])[0].text).toMatch(/was not found/);
			});
		});

		it("returns a PDF as an embedded resource", async () => {
			mockClient().downloadSpotter3File.mockResolvedValueOnce(
				new Response("%PDF-1.7"),
			);
			await server.init();
			const { callTool } = connect(server);
			const pdfId = fileIdFor("Report_Ab12.pdf");

			const result = await callTool("get_file", { file_id: pdfId });

			expect(result.isError).toBeUndefined();
			expect(result.structuredContent).toEqual({
				file_id: pdfId,
				file_type: "pdf",
			});
			expect((result.content as any[])[1]).toEqual({
				type: "resource",
				resource: {
					uri: "thoughtspot-file:///conv-1/Report_Ab12.pdf",
					mimeType: "application/pdf",
					blob: btoa("%PDF-1.7"),
				},
			});
		});

		describe("as_file download links", () => {
			const origin = "https://mcp.example.com";
			let downloads: ReturnType<typeof fakeFileDownloadNamespace>;

			beforeEach(() => {
				downloads = fakeFileDownloadNamespace();
				(server as any).ctx.env.FILE_DOWNLOAD_OBJECT = downloads.namespace;
				mockProps.publicOrigin = origin;
			});

			afterEach(() => {
				mockProps.publicOrigin = undefined;
			});

			it("returns a single-use link instead of the file, without downloading it", async () => {
				await server.init();
				const { callTool } = connect(server);
				const id = fileIdFor("total_sales_20261205_034133_M_Jr.csv");

				const result = await callTool("get_file", {
					file_id: id,
					as_file: true,
				});

				expect(mockClient().downloadSpotter3File).not.toHaveBeenCalled();
				const content = result.structuredContent as any;
				expect(content).toMatchObject({
					file_id: id,
					file_type: "csv",
					file_name: "total_sales.csv",
				});
				expect(content.download_link).toMatch(
					/^https:\/\/mcp\.example\.com\/files\/download\/[A-Za-z0-9_-]{43}$/,
				);
				expect(Date.parse(content.download_link_expires_at)).toBeGreaterThan(
					Date.now(),
				);
				expect((result.content as any[]).length).toBe(1);

				// The grant holds the caller's credentials and this one file.
				const grantId = content.download_link.split("/").pop();
				const { takeFileDownloadGrant } = await import(
					"../../src/servers/file-download-grant-store"
				);
				const grant = await takeFileDownloadGrant(downloads.namespace, grantId);
				expect(grant).toMatchObject({
					client: {
						instanceUrl: "https://test.thoughtspot.cloud",
						token: "test-access-token",
					},
					file: {
						source: "spotter3",
						conversationId: "conv-1",
						tsFileId: "total_sales_20261205_034133_M_Jr.csv",
					},
					fileName: "total_sales.csv",
					mimeType: "text/csv",
					envelopeMaxBytes: 10 * 1024 * 1024,
				});
			});

			it("refuses a file type it cannot serve", async () => {
				await server.init();
				const { callTool } = connect(server);

				const result = await callTool("get_file", {
					file_id: fileIdFor("model_Ab12.pkl"),
					as_file: true,
				});

				expect(result.isError).toBe(true);
				expect(downloads.instances.size).toBe(0);
			});

			it("returns the file inline when the server has no public origin", async () => {
				mockProps.publicOrigin = undefined;
				mockClient().downloadSpotter3File.mockResolvedValueOnce(
					new Response("a,b\n1,2\n"),
				);
				await server.init();
				const { callTool } = connect(server);

				const result = await callTool("get_file", {
					file_id: fileIdFor("x_Ab12.csv"),
					as_file: true,
				});

				expect((result.content as any[])[1].type).toBe("resource");
				expect(downloads.instances.size).toBe(0);
			});
		});

		it("returns a CSV unchanged as an embedded resource with as_file", async () => {
			const csv = "region,total_sales\nWest,335888644.006\n";
			mockClient().downloadSpotter3File.mockResolvedValueOnce(
				new Response(csv),
			);
			await server.init();
			const { callTool } = connect(server);
			const csvId = fileIdFor("sales_Ab12.csv");

			const result = await callTool("get_file", {
				file_id: csvId,
				as_file: true,
				max_rows: 1,
			});

			expect(result.isError).toBeUndefined();
			expect(result.structuredContent).toEqual({
				file_id: csvId,
				file_type: "csv",
			});
			expect((result.content as any[])[1]).toEqual({
				type: "resource",
				resource: {
					uri: "thoughtspot-file:///conv-1/sales_Ab12.csv",
					mimeType: "text/csv",
					blob: btoa(csv),
				},
			});
		});

		it("returns an image as an embedded resource with as_file", async () => {
			mockClient().downloadSpotter3File.mockResolvedValueOnce(
				new Response("png-bytes"),
			);
			await server.init();
			const { callTool } = connect(server);

			const result = await callTool("get_file", {
				file_id: fileIdFor("chart_Ab12.png"),
				as_file: true,
			});

			expect((result.content as any[])[1]).toMatchObject({
				type: "resource",
				resource: { mimeType: "image/png", blob: btoa("png-bytes") },
			});
		});

		it("returns an image as image content", async () => {
			mockClient().downloadSpotter3File.mockResolvedValueOnce(
				new Response("png-bytes"),
			);
			await server.init();
			const { callTool } = connect(server);

			const result = await callTool("get_file", {
				file_id: fileIdFor("chart.PNG"),
			});

			expect((result.content as any[])[1]).toEqual({
				type: "image",
				mimeType: "image/png",
				data: btoa("png-bytes"),
			});
		});

		it("refuses an unsupported file type without downloading it", async () => {
			await server.init();
			const { callTool } = connect(server);

			const result = await callTool("get_file", {
				file_id: fileIdFor("workbook.xlsx"),
			});

			expect(result.isError).toBe(true);
			expect((result.content as any[])[0].text).toMatch(/type "xlsx"/);
			expect(mockClient().downloadSpotter3File).not.toHaveBeenCalled();
		});

		it("returns an error for a malformed file_id", async () => {
			await server.init();
			const { callTool } = connect(server);

			const result = await callTool("get_file", { file_id: "report.csv" });

			expect(result.isError).toBe(true);
			expect((result.content as any[])[0].text).toMatch(/Invalid file_id/);
			expect(mockClient().downloadSpotter3File).not.toHaveBeenCalled();
		});

		it("refuses a file over the size cap", async () => {
			mockClient().downloadSpotter3File.mockResolvedValueOnce(
				new Response("a,b\n", {
					headers: { "content-length": String(11 * 1024 * 1024) },
				}),
			);
			await server.init();
			const { callTool } = connect(server);

			const result = await callTool("get_file", { file_id: fileId });

			expect(result.isError).toBe(true);
			expect((result.content as any[])[0].text).toMatch(
				/too large to return \(over 10 MB\)/,
			);
		});

		it("reports a file that is not a CSV table", async () => {
			mockClient().downloadSpotter3File.mockResolvedValueOnce(new Response(""));
			await server.init();
			const { callTool } = connect(server);

			const result = await callTool("get_file", { file_id: fileId });

			expect(result.isError).toBe(true);
			expect((result.content as any[])[0].text).toMatch(
				/could not be read as a CSV table/,
			);
		});

		it.each([
			[400, '{"error_code":"FILE_EXPIRED"}', /has expired/],
			[403, "Download not permitted", /do not have permission/],
			[404, "File not found", /was not found, or file download is disabled/],
			[429, "rate limit", /rate limit was reached/],
			[500, "boom", /Failed to fetch the file/],
			[400, "Invalid file name", /Failed to fetch the file/],
		])(
			"maps an upstream %i (%s) to a clear error",
			async (status, body, message) => {
				mockClient().downloadSpotter3File.mockRejectedValueOnce(
					new ThoughtSpotApiError(status, "downloadSpotter3File", body),
				);
				await server.init();
				const { callTool } = connect(server);

				const result = await callTool("get_file", { file_id: fileId });

				expect(result.isError).toBe(true);
				expect((result.content as any[])[0].text).toMatch(message);
			},
		);

		it("asks the user to reauthenticate on an upstream 401", async () => {
			mockClient().downloadSpotter3File.mockRejectedValueOnce(
				new ThoughtSpotApiError(401, "downloadSpotter3File", ""),
			);
			await server.init();
			const { callTool } = connect(server);

			const result = await callTool("get_file", { file_id: fileId });

			expect(result.isError).toBe(true);
			expect((result.content as any[])[0].text).toMatch(/reauthenticate/);
		});
	});

	describe("Spotter answer data and iframe suppression URL flags", () => {
		const answerId = JSON.stringify({ session_id: "session-9", gen_no: 3 });
		const embedUrl =
			"https://test.thoughtspot.cloud/?tsmcp=true#/embed/conv-assist-answer?sessionId=session-9&genNo=3";

		const mockClient = () =>
			new thoughtspotClient.ThoughtSpotClient({
				instanceUrl: "https://test.thoughtspot.cloud",
				token: "test-access-token",
				tenantId: "",
				orgId: "",
				userId: "",
			}) as any;

		const toolByName = (tools: any[], name: string) =>
			tools.find((tool) => tool.name === name);

		it("exposes ANALYTICS_AGENT_ANSWER on get_data, iframe-first, by default", async () => {
			await server.init();
			const { listTools } = connect(server);

			const { tools } = await listTools();
			const getData = toolByName(tools, "get_data");
			expect(getData.inputSchema.properties.object_type.enum).toContain(
				"ANALYTICS_AGENT_ANSWER",
			);
			expect(getData.description).toMatch(
				/present the Agent's answer with the visualization it provides/,
			);
			const update = toolByName(tools, "get_session_updates").outputSchema
				.properties.session_updates.items.properties;
			expect(update).toHaveProperty("iframe_url");
			expect(update.answer_id.description).toMatch(/get_data/);
		});

		it("removes iframe references from tool definitions with suppress-iframes", async () => {
			mockProps.suppressIframes = true;
			await server.init();
			const { listTools } = connect(server);

			const { tools } = await listTools();
			const getData = toolByName(tools, "get_data");
			expect(getData.inputSchema.properties.object_type.enum).toContain(
				"ANALYTICS_AGENT_ANSWER",
			);
			expect(getData.description).toMatch(/come with no visualization/);
			expect(getData.description).not.toMatch(
				/present the Agent's answer with the visualization it provides/,
			);
		});

		it("fetches a Spotter answer's rows through the CSV export", async () => {
			mockClient().exportAnswerReport.mockResolvedValueOnce({
				text: vi.fn().mockResolvedValue("Region,Revenue\nEast,100\nWest,50\n"),
			});
			await server.init();
			const { callTool } = connect(server);

			const result = await callTool("get_data", {
				object_id: answerId,
				object_type: "ANALYTICS_AGENT_ANSWER",
				max_rows: 1,
			});

			expect(result.isError).toBeUndefined();
			expect(mockClient().exportAnswerReport).toHaveBeenCalledWith({
				session_identifier: "session-9",
				generation_number: 3,
				file_format: "CSV",
			});
			expect(result.structuredContent).toEqual({
				data: [
					{
						columns: ["Region", "Revenue"],
						data_rows: [["East", "100"]],
						total_row_count: 2,
					},
				],
			});
		});

		it("returns an error for a malformed answer_id", async () => {
			mockProps.suppressIframes = true;
			await server.init();
			const { callTool } = connect(server);

			const result = await callTool("get_data", {
				object_id: "not-json",
				object_type: "ANALYTICS_AGENT_ANSWER",
			});

			expect(result.isError).toBe(true);
			expect((result.content as any[])[0].text).toMatch(/Invalid answer_id/);
		});

		it("returns a re-ask hint when the export fails", async () => {
			mockClient().exportAnswerReport.mockRejectedValueOnce(
				new Error("session expired"),
			);
			await server.init();
			const { callTool } = connect(server);

			const result = await callTool("get_data", {
				object_id: answerId,
				object_type: "ANALYTICS_AGENT_ANSWER",
			});

			expect(result.isError).toBe(true);
			expect((result.content as any[])[0].text).toMatch(
				/session expired.*ask the Analytics Agent the question again/s,
			);
		});

		describe("expired answers", () => {
			const reloadableAnswerId = JSON.stringify({
				session_id: "session-9",
				gen_no: 3,
				conversation_id: "conv-1",
				message_id: "msg-1",
			});

			const markEdited = (...messageIds: string[]) =>
				mockClient().fetchSpotter3EditedMessageIds.mockResolvedValueOnce(
					new Set(messageIds),
				);

			it("reads an unedited answer with the ids in answer_id, without loading it", async () => {
				await server.init();
				const { callTool } = connect(server);

				const result = await callTool("get_data", {
					object_id: reloadableAnswerId,
					object_type: "ANALYTICS_AGENT_ANSWER",
				});

				expect(result.isError).toBeUndefined();
				expect(mockClient().fetchSpotter3EditedMessageIds).toHaveBeenCalledWith(
					{
						conversationId: "conv-1",
					},
				);
				expect(mockClient().loadSpotter3Answer).not.toHaveBeenCalled();
				expect(mockClient().exportAnswerReport).toHaveBeenCalledWith({
					session_identifier: "session-9",
					generation_number: 3,
					file_format: "CSV",
				});
			});

			it("loads an expired answer again through its conversation and retries the export", async () => {
				mockClient()
					.exportAnswerReport.mockRejectedValueOnce(
						new ThoughtSpotApiError(400, "exportAnswerReport"),
					)
					.mockResolvedValueOnce({
						text: vi.fn().mockResolvedValue("Region,Revenue\nEast,100\n"),
					});
				await server.init();
				const { callTool } = connect(server);

				const result = await callTool("get_data", {
					object_id: reloadableAnswerId,
					object_type: "ANALYTICS_AGENT_ANSWER",
				});

				expect(result.isError).toBeUndefined();
				expect(mockClient().loadSpotter3Answer).toHaveBeenCalledWith({
					conversationId: "conv-1",
					messageId: "msg-1",
				});
				expect(mockClient().exportAnswerReport).toHaveBeenLastCalledWith({
					session_identifier: "session-fresh",
					generation_number: 5,
					file_format: "CSV",
				});
				expect(result.structuredContent).toMatchObject({
					data: [
						{ columns: ["Region", "Revenue"], data_rows: [["East", "100"]] },
					],
				});
			});

			it("reads an edited answer from its latest version", async () => {
				markEdited("msg-1");
				await server.init();
				const { callTool } = connect(server);

				const result = await callTool("get_data", {
					object_id: reloadableAnswerId,
					object_type: "ANALYTICS_AGENT_ANSWER",
				});

				expect(result.isError).toBeUndefined();
				expect(mockClient().loadSpotter3Answer).toHaveBeenCalledWith({
					conversationId: "conv-1",
					messageId: "msg-1",
				});
				expect(mockClient().exportAnswerReport).toHaveBeenCalledTimes(1);
				expect(mockClient().exportAnswerReport).toHaveBeenCalledWith({
					session_identifier: "session-fresh",
					generation_number: 5,
					file_format: "CSV",
				});
			});

			it("does not load an answer when another message was edited", async () => {
				markEdited("msg-other");
				await server.init();
				const { callTool } = connect(server);

				await callTool("get_data", {
					object_id: reloadableAnswerId,
					object_type: "ANALYTICS_AGENT_ANSWER",
				});

				expect(mockClient().loadSpotter3Answer).not.toHaveBeenCalled();
			});

			it("reads with the ids in answer_id when the conversation cannot be read", async () => {
				mockClient().fetchSpotter3EditedMessageIds.mockRejectedValueOnce(
					new ThoughtSpotApiError(500, "getAgentConversation"),
				);
				await server.init();
				const { callTool } = connect(server);

				const result = await callTool("get_data", {
					object_id: reloadableAnswerId,
					object_type: "ANALYTICS_AGENT_ANSWER",
				});

				expect(result.isError).toBeUndefined();
				expect(mockClient().loadSpotter3Answer).not.toHaveBeenCalled();
				expect(mockClient().exportAnswerReport).toHaveBeenCalledWith(
					expect.objectContaining({ session_identifier: "session-9" }),
				);
			});

			it("falls back to the ids in answer_id when loading an edited answer fails", async () => {
				markEdited("msg-1");
				mockClient().loadSpotter3Answer.mockRejectedValueOnce(
					new ThoughtSpotApiError(500, "loadAgentConversationAnswer"),
				);
				await server.init();
				const { callTool } = connect(server);

				const result = await callTool("get_data", {
					object_id: reloadableAnswerId,
					object_type: "ANALYTICS_AGENT_ANSWER",
				});

				expect(result.isError).toBeUndefined();
				expect(mockClient().loadSpotter3Answer).toHaveBeenCalledTimes(1);
				expect(mockClient().exportAnswerReport).toHaveBeenCalledWith(
					expect.objectContaining({ session_identifier: "session-9" }),
				);
			});

			it("passes an auth failure from the load through", async () => {
				markEdited("msg-1");
				mockClient().loadSpotter3Answer.mockRejectedValueOnce(
					new ThoughtSpotApiError(401, "loadAgentConversationAnswer"),
				);
				await server.init();
				const { callTool } = connect(server);

				const result = await callTool("get_data", {
					object_id: reloadableAnswerId,
					object_type: "ANALYTICS_AGENT_ANSWER",
				});

				expect(result.isError).toBe(true);
				expect(mockClient().exportAnswerReport).not.toHaveBeenCalled();
			});

			it("does not load again when the export of a just-loaded answer fails", async () => {
				markEdited("msg-1");
				mockClient().exportAnswerReport.mockRejectedValueOnce(
					new ThoughtSpotApiError(400, "exportAnswerReport"),
				);
				await server.init();
				const { callTool } = connect(server);

				const result = await callTool("get_data", {
					object_id: reloadableAnswerId,
					object_type: "ANALYTICS_AGENT_ANSWER",
				});

				expect(result.isError).toBe(true);
				expect(mockClient().loadSpotter3Answer).toHaveBeenCalledTimes(1);
				expect(mockClient().exportAnswerReport).toHaveBeenCalledTimes(1);
			});

			it("does not reload when the export's CSV cannot be parsed", async () => {
				mockClient().exportAnswerReport.mockResolvedValueOnce({
					text: vi.fn().mockResolvedValue(""),
				});
				await server.init();
				const { callTool } = connect(server);

				const result = await callTool("get_data", {
					object_id: reloadableAnswerId,
					object_type: "ANALYTICS_AGENT_ANSWER",
				});

				expect(result.isError).toBe(true);
				expect(mockClient().loadSpotter3Answer).not.toHaveBeenCalled();
				const text = (result.content as any[])[0].text;
				expect(text).toMatch(/Could not parse the answer's CSV export/);
				expect(text).not.toMatch(/may have expired/);
			});

			it("does not reload on a permission error", async () => {
				mockClient().exportAnswerReport.mockRejectedValueOnce(
					new ThoughtSpotApiError(403, "exportAnswerReport"),
				);
				await server.init();
				const { callTool } = connect(server);

				const result = await callTool("get_data", {
					object_id: reloadableAnswerId,
					object_type: "ANALYTICS_AGENT_ANSWER",
				});

				expect(result.isError).toBe(true);
				expect(mockClient().loadSpotter3Answer).not.toHaveBeenCalled();
			});

			it("cannot reload an answer_id without conversation ids", async () => {
				mockClient().exportAnswerReport.mockRejectedValueOnce(
					new ThoughtSpotApiError(400, "exportAnswerReport"),
				);
				await server.init();
				const { callTool } = connect(server);

				const result = await callTool("get_data", {
					object_id: answerId,
					object_type: "ANALYTICS_AGENT_ANSWER",
				});

				expect(result.isError).toBe(true);
				expect(mockClient().loadSpotter3Answer).not.toHaveBeenCalled();
				expect((result.content as any[])[0].text).toMatch(
					/ask the Analytics Agent the question again/,
				);
			});

			it("asks to re-ask when the conversation itself is gone", async () => {
				mockClient().exportAnswerReport.mockRejectedValueOnce(
					new ThoughtSpotApiError(400, "exportAnswerReport"),
				);
				mockClient().loadSpotter3Answer.mockRejectedValueOnce(
					new ThoughtSpotApiError(404, "loadAgentConversationAnswer"),
				);
				await server.init();
				const { callTool } = connect(server);

				const result = await callTool("get_data", {
					object_id: reloadableAnswerId,
					object_type: "ANALYTICS_AGENT_ANSWER",
				});

				expect(result.isError).toBe(true);
				expect((result.content as any[])[0].text).toMatch(
					/conversation may have expired.*ask the Analytics Agent the question again/s,
				);
				const span = trace.getSpan(context.active()) as any;
				expect(span.setAttributes).toHaveBeenCalledWith(
					expect.objectContaining({ upstream_status: 404 }),
				);
				expect(span.setStatus).toHaveBeenCalledWith({
					code: SpanStatusCode.ERROR,
					message:
						"get_data (ANALYTICS_AGENT_ANSWER) upstream error (status 404)",
				});
			});

			describe("SpotterX", () => {
				const spotterXAnswerId = JSON.stringify({
					session_id: "session-9",
					gen_no: 3,
					conversation_id: "cx-conv-1",
				});

				it("remints the answer from its stored recipe and retries the export", async () => {
					mockClient()
						.exportAnswerReport.mockRejectedValueOnce(
							new ThoughtSpotApiError(400, "exportAnswerReport"),
						)
						.mockResolvedValueOnce({
							text: vi.fn().mockResolvedValue("Region,Revenue\nEast,100\n"),
						});
					await server.init();
					const { callTool } = connect(server);

					const result = await callTool("get_data", {
						object_id: spotterXAnswerId,
						object_type: "ANALYTICS_AGENT_ANSWER",
					});

					expect(result.isError).toBeUndefined();
					expect(mockClient().loadSpotter3Answer).not.toHaveBeenCalled();
					expect(mockClient().fetchSpotterXAnswerRecipe).toHaveBeenCalledWith({
						conversationId: "cx-conv-1",
						sessionId: "session-9",
						genNo: 3,
					});
					expect(mockClient().remintSpotterXAnswer).toHaveBeenCalledWith({
						recipe: { recipe_version: "recipe.v1" },
					});
					expect(mockClient().exportAnswerReport).toHaveBeenLastCalledWith({
						session_identifier: "session-reminted",
						generation_number: 7,
						file_format: "CSV",
					});
					expect(result.structuredContent).toMatchObject({
						data: [
							{ columns: ["Region", "Revenue"], data_rows: [["East", "100"]] },
						],
					});
				});

				it("asks to re-ask when the answer has no stored recipe", async () => {
					mockClient().exportAnswerReport.mockRejectedValueOnce(
						new ThoughtSpotApiError(400, "exportAnswerReport"),
					);
					mockClient().fetchSpotterXAnswerRecipe.mockRejectedValueOnce(
						new ThoughtSpotApiError(404, "fetchSpotterXArtifact"),
					);
					await server.init();
					const { callTool } = connect(server);

					const result = await callTool("get_data", {
						object_id: spotterXAnswerId,
						object_type: "ANALYTICS_AGENT_ANSWER",
					});

					expect(result.isError).toBe(true);
					expect(mockClient().remintSpotterXAnswer).not.toHaveBeenCalled();
					expect((result.content as any[])[0].text).toMatch(
						/ask the Analytics Agent the question again/,
					);
				});

				it("says so when the user lost access to the data model", async () => {
					mockClient().exportAnswerReport.mockRejectedValueOnce(
						new ThoughtSpotApiError(400, "exportAnswerReport"),
					);
					mockClient().remintSpotterXAnswer.mockRejectedValueOnce(
						new SpotterXAnswerAccessDeniedError(
							400,
							JSON.stringify({ error_code: "WORKSHEET_NOT_FOUND" }),
						),
					);
					await server.init();
					const { callTool } = connect(server);

					const result = await callTool("get_data", {
						object_id: spotterXAnswerId,
						object_type: "ANALYTICS_AGENT_ANSWER",
					});

					expect(result.isError).toBe(true);
					const text = (result.content as any[])[0].text;
					expect(text).toMatch(/no longer have access to the data model/);
					expect(text).not.toMatch(/may have expired/);
				});
			});
		});

		it("returns a permission hint when the export is forbidden", async () => {
			mockClient().exportAnswerReport.mockRejectedValueOnce(
				new ThoughtSpotApiError(403, "exportAnswerReport"),
			);
			await server.init();
			const { callTool } = connect(server);

			const result = await callTool("get_data", {
				object_id: answerId,
				object_type: "ANALYTICS_AGENT_ANSWER",
			});

			expect(result.isError).toBe(true);
			const text = (result.content as any[])[0].text;
			expect(text).toMatch(/permission to download/);
			expect(text).not.toMatch(/may have expired/);
		});

		it("passes suppress-iframes to the stream processing on send_session_message", async () => {
			mockProps.suppressIframes = true;
			vi.spyOn(server as any, "getStorageService").mockReturnValue({
				initializeConversation: vi.fn().mockResolvedValue(undefined),
				appendMessages: vi.fn().mockResolvedValue(undefined),
			});
			const send = vi
				.spyOn(ThoughtSpotService.prototype, "sendSpotter3MessageStreaming")
				.mockResolvedValue(undefined);
			await server.init();
			const { callTool } = connect(server);

			await callTool("send_session_message", {
				analytical_session_id: "conv-1",
				message: "Revenue by region",
			});

			expect(send).toHaveBeenCalledWith(
				"conv-1",
				"Revenue by region",
				SpotterResponseFormat.SIMPLIFIED,
				expect.any(Function),
				undefined,
				true,
				false,
			);
		});
	});

	describe("Get Relevant Questions Tool", () => {
		// Using real service with mocked client, no service method mocks needed

		it("should return relevant questions for a query", async () => {
			await server.init();
			const { callTool } = connect(server);

			const result = await callTool("getRelevantQuestions", {
				query: "Show me revenue data",
				datasourceIds: ["ds-123", "ds-456"],
			});

			expect(result.isError).toBeUndefined();
			expect((result.structuredContent as any).questions).toHaveLength(2);
			expect((result.structuredContent as any).questions[0].question).toBe(
				"What is the total revenue?",
			);
			expect((result.structuredContent as any).questions[1].question).toBe(
				"How many customers do we have?",
			);
		});

		it("should handle error from service", async () => {
			// Mock client to return error
			vi.spyOn(thoughtspotClient, "ThoughtSpotClient").mockReturnValue({
				getSessionInfo: vi.fn().mockResolvedValue({
					clusterId: "test-cluster-123",
					clusterName: "test-cluster",
					releaseVersion: "1.0.0",
					userGUID: "test-user-123",
					configInfo: {
						mixpanelConfig: {
							devSdkKey: "test-dev-token",
							prodSdkKey: "test-prod-token",
							production: false,
						},
						selfClusterName: "test-cluster",
						selfClusterId: "test-cluster-123",
					},
					userName: "test-user",
					currentOrgId: "test-org",
					privileges: ["DATADOWNLOADING"],
					enableSpotterDataSourceDiscovery: true,
				}),
				queryGetDecomposedQuery: vi
					.fn()
					.mockRejectedValue(new Error("Service unavailable")),
				instanceUrl: "https://test.thoughtspot.cloud",
			} as any);

			await server.init();
			const { callTool } = connect(server);

			const result = await callTool("getRelevantQuestions", {
				query: "Show me revenue data",
				datasourceIds: ["ds-123"],
			});

			// When error occurs, the code returns the query as fallback (graceful degradation)
			expect(result.isError).toBeUndefined();
			const resultText = JSON.parse((result.content as any[])[0].text);
			expect(resultText.questions).toBeInstanceOf(Array);
			expect(resultText.questions[0].question).toBe("Show me revenue data");
			expect(resultText.questions[0].datasourceId).toBe("ds-123");
		});

		it("should handle error from service with multiple datasource IDs", async () => {
			// Mock client to return error
			vi.spyOn(thoughtspotClient, "ThoughtSpotClient").mockReturnValue({
				getSessionInfo: vi.fn().mockResolvedValue({
					clusterId: "test-cluster-123",
					clusterName: "test-cluster",
					releaseVersion: "1.0.0",
					userGUID: "test-user-123",
					configInfo: {
						mixpanelConfig: {
							devSdkKey: "test-dev-token",
							prodSdkKey: "test-prod-token",
							production: false,
						},
						selfClusterName: "test-cluster",
						selfClusterId: "test-cluster-123",
					},
					userName: "test-user",
					currentOrgId: "test-org",
					privileges: ["DATADOWNLOADING"],
					enableSpotterDataSourceDiscovery: true,
				}),
				queryGetDecomposedQuery: vi
					.fn()
					.mockRejectedValue(new Error("Service unavailable")),
				instanceUrl: "https://test.thoughtspot.cloud",
			} as any);

			await server.init();
			const { callTool } = connect(server);

			const result = await callTool("getRelevantQuestions", {
				query: "What are the sales?",
				datasourceIds: ["ds-123", "ds-456", "ds-789"],
			});

			// Should use the first datasourceId for the fallback
			expect(result.isError).toBeUndefined();
			const resultText = JSON.parse((result.content as any[])[0].text);
			expect(resultText.questions).toBeInstanceOf(Array);
			expect(resultText.questions[0].question).toBe("What are the sales?");
			expect(resultText.questions[0].datasourceId).toBe("ds-123");
			// Verify structuredContent is also set
			expect((result.structuredContent as any).questions).toEqual(
				resultText.questions,
			);
		});

		it("should handle error from service with empty datasourceIds array", async () => {
			// Mock client to return error
			vi.spyOn(thoughtspotClient, "ThoughtSpotClient").mockReturnValue({
				getSessionInfo: vi.fn().mockResolvedValue({
					clusterId: "test-cluster-123",
					clusterName: "test-cluster",
					releaseVersion: "1.0.0",
					userGUID: "test-user-123",
					configInfo: {
						mixpanelConfig: {
							devSdkKey: "test-dev-token",
							prodSdkKey: "test-prod-token",
							production: false,
						},
						selfClusterName: "test-cluster",
						selfClusterId: "test-cluster-123",
					},
					userName: "test-user",
					currentOrgId: "test-org",
					privileges: ["DATADOWNLOADING"],
					enableSpotterDataSourceDiscovery: true,
				}),
				queryGetDecomposedQuery: vi
					.fn()
					.mockRejectedValue(new Error("Network error")),
				instanceUrl: "https://test.thoughtspot.cloud",
			} as any);

			await server.init();
			const { callTool } = connect(server);

			const result = await callTool("getRelevantQuestions", {
				query: "Show me data",
				datasourceIds: [],
			});

			// Should handle empty array gracefully (fallback to empty string for datasourceId)
			expect(result.isError).toBeUndefined();
			const resultText = JSON.parse((result.content as any[])[0].text);
			expect(resultText.questions).toBeInstanceOf(Array);
			expect(resultText.questions[0].question).toBe("Show me data");
			expect(resultText.questions[0].datasourceId).toBe("");
		});

		it("should handle empty questions response", async () => {
			// Mock client to return empty questions
			vi.spyOn(thoughtspotClient, "ThoughtSpotClient").mockReturnValue({
				getSessionInfo: vi.fn().mockResolvedValue({
					clusterId: "test-cluster-123",
					clusterName: "test-cluster",
					releaseVersion: "1.0.0",
					userGUID: "test-user-123",
					configInfo: {
						mixpanelConfig: {
							devSdkKey: "test-dev-token",
							prodSdkKey: "test-prod-token",
							production: false,
						},
						selfClusterName: "test-cluster",
						selfClusterId: "test-cluster-123",
					},
					userName: "test-user",
					currentOrgId: "test-org",
					privileges: ["DATADOWNLOADING"],
					enableSpotterDataSourceDiscovery: true,
				}),
				queryGetDecomposedQuery: vi.fn().mockResolvedValue({
					decomposedQueryResponse: {
						decomposedQueries: [],
					},
				}),
				instanceUrl: "https://test.thoughtspot.cloud",
			} as any);

			await server.init();
			const { callTool } = connect(server);

			const result = await callTool("getRelevantQuestions", {
				query: "Show me revenue data",
				datasourceIds: ["ds-123"],
			});

			expect(result.isError).toBeUndefined();
			expect((result.content as any[])[0].text).toBe(
				"No relevant questions found",
			);
		});

		it("should handle optional additional context", async () => {
			await server.init();
			const { callTool } = connect(server);

			const result = await callTool("getRelevantQuestions", {
				query: "Show me revenue data",
				datasourceIds: ["ds-123"],
				additionalContext: "Previous data showed declining trends",
			});

			expect(result.isError).toBeUndefined();
			expect((result.structuredContent as any).questions).toHaveLength(2);
			expect((result.structuredContent as any).questions[0].question).toBe(
				"What is the total revenue?",
			);
			expect((result.structuredContent as any).questions[1].question).toBe(
				"How many customers do we have?",
			);
		});
	});

	describe("Get Answer Tool", () => {
		// Using real service with mocked client, no service method mocks needed

		it("should return answer for a question", async () => {
			await server.init();
			const { callTool } = connect(server);

			const result = await callTool("getAnswer", {
				question: "What is the total revenue?",
				datasourceId: "ds-123",
			});

			expect(result.isError).toBeUndefined();
			expect(result.content as any[]).toHaveLength(1);
			expect((result.structuredContent as any).question).toBe(
				"What is the total revenue?",
			);
			expect((result.structuredContent as any).session_identifier).toBe(
				"session-123",
			);
			expect((result.structuredContent as any).generation_number).toBe(1);
			expect((result.structuredContent as any).frame_url).toBe(
				"https://test.thoughtspot.cloud/?tsmcp=true#/embed/conv-assist-answer?sessionId=session-123&genNo=1&acSessionId=acSession-123&acGenNo=1",
			);
			expect((result.structuredContent as any).data).toBe(
				"The total revenue is $1,000,000",
			);
		});

		it("should handle error from service", async () => {
			// Mock client to return error
			vi.spyOn(thoughtspotClient, "ThoughtSpotClient").mockReturnValue({
				getSessionInfo: vi.fn().mockResolvedValue({
					clusterId: "test-cluster-123",
					clusterName: "test-cluster",
					releaseVersion: "1.0.0",
					userGUID: "test-user-123",
					configInfo: {
						mixpanelConfig: {
							devSdkKey: "test-dev-token",
							prodSdkKey: "test-prod-token",
							production: false,
						},
						selfClusterName: "test-cluster",
						selfClusterId: "test-cluster-123",
					},
					userName: "test-user",
					currentOrgId: "test-org",
					privileges: ["DATADOWNLOADING"],
					enableSpotterDataSourceDiscovery: true,
				}),
				singleAnswer: vi
					.fn()
					.mockRejectedValue(new Error("Question not found")),
				instanceUrl: "https://test.thoughtspot.cloud",
			} as any);

			await server.init();
			const { callTool } = connect(server);

			const result = await callTool("getAnswer", {
				question: "What is the total revenue?",
				datasourceId: "ds-123",
			});

			expect(result.isError).toBe(true);
			expect((result.content as any[])[0].text).toBe(
				"ERROR: Encountered an error while creating the answer. Please check your inputs and try again.",
			);
		});
	});

	describe("Create Liveboard Tool", () => {
		// Using real service with mocked client, no service method mocks needed

		it("should create liveboard successfully", async () => {
			await server.init();
			const { callTool } = connect(server);

			const result = await callTool("createLiveboard", {
				name: "Revenue Dashboard",
				answers: [
					{
						question: "What is the total revenue?",
						session_identifier: "session-123",
						generation_number: 1,
					},
				],
				noteTile: `<h2 class="theme-module__editor-h2" dir="ltr" style="text-align: center;">
                    <span style="white-space: pre-wrap;">Revenue Analysis Dashboard</span>
                </h2>
                <p class="theme-module__editor-paragraph" dir="ltr">
                    <span style="white-space: pre-wrap;">
                        This liveboard shows the total revenue for the current period. Generated on ${new Date().toLocaleDateString()} ${new Date().toLocaleTimeString()}
                    </span>
                </p>
                <div class="pinboard-note-tile-module__noteTileBg editor-module__bgNode"></div>`,
			});

			expect(result.isError).toBeUndefined();
			expect((result.content as any[])[0].text).toContain(
				"Liveboard created successfully",
			);
			expect((result.content as any[])[0].text).toContain(
				"https://test.thoughtspot.cloud/#/insights/pinboard/liveboard-123",
			);
		});

		it("should handle error from service", async () => {
			// Mock client to return error
			vi.spyOn(thoughtspotClient, "ThoughtSpotClient").mockReturnValue({
				getSessionInfo: vi.fn().mockResolvedValue({
					clusterId: "test-cluster-123",
					clusterName: "test-cluster",
					releaseVersion: "1.0.0",
					userGUID: "test-user-123",
					configInfo: {
						mixpanelConfig: {
							devSdkKey: "test-dev-token",
							prodSdkKey: "test-prod-token",
							production: false,
						},
						selfClusterName: "test-cluster",
						selfClusterId: "test-cluster-123",
					},
					userName: "test-user",
					currentOrgId: "test-org",
					privileges: ["DATADOWNLOADING"],
					enableSpotterDataSourceDiscovery: true,
				}),
				exportUnsavedAnswerTML: vi.fn().mockResolvedValue({
					answer: {
						name: "Test Answer",
					},
				}),
				importMetadataTML: vi
					.fn()
					.mockRejectedValue(new Error("Failed to create liveboard")),
				instanceUrl: "https://test.thoughtspot.cloud",
			} as any);

			await server.init();
			const { callTool } = connect(server);

			const result = await callTool("createLiveboard", {
				name: "Revenue Dashboard",
				answers: [
					{
						question: "What is the total revenue?",
						session_identifier: "session-123",
						generation_number: 1,
					},
				],
				noteTile: `<h2 class="theme-module__editor-h2" dir="ltr" style="text-align: center;">
                    <span style="white-space: pre-wrap;">Revenue Analysis Dashboard</span>
                </h2>
                <p class="theme-module__editor-paragraph" dir="ltr">
                    <span style="white-space: pre-wrap;">
                        This liveboard shows the total revenue for the current period. Generated on ${new Date().toLocaleDateString()} ${new Date().toLocaleTimeString()}
                    </span>
                </p>
                <div class="pinboard-note-tile-module__noteTileBg editor-module__bgNode"></div>`,
			});

			expect(result.isError).toBe(true);
			expect((result.content as any[])[0].text).toBe(
				"ERROR: Encountered an error while creating the liveboard. Please check your inputs and try again.",
			);
		});

		it("should pass answers with correct shape to fetchTMLAndCreateLiveboard", async () => {
			await server.init();
			const { callTool } = connect(server);

			const mockFetchTMLAndCreateLiveboard = vi
				.spyOn(ThoughtSpotService.prototype, "fetchTMLAndCreateLiveboard")
				.mockResolvedValue({
					url: "https://test.thoughtspot.cloud/#/insights/pinboard/liveboard-123",
					error: null,
				});

			await callTool("createLiveboard", {
				name: "Revenue Dashboard",
				answers: [
					{
						question: "What is the total revenue?",
						session_identifier: "session-123",
						generation_number: 1,
					},
					{
						question: "How many customers?",
						session_identifier: "session-456",
						generation_number: 2,
					},
				],
				noteTile: "<p>Summary</p>",
			});

			expect(mockFetchTMLAndCreateLiveboard).toHaveBeenCalledWith(
				"Revenue Dashboard",
				[
					{
						title: "What is the total revenue?",
						session_identifier: "session-123",
						generation_number: 1,
					},
					{
						title: "How many customers?",
						session_identifier: "session-456",
						generation_number: 2,
					},
				],
				"<p>Summary</p>",
			);
		});
	});

	describe("List Resources", () => {
		// Using real service with mocked client, no service method mocks needed

		it("should return list of datasources as resources", async () => {
			await server.init();
			const { listResources } = connect(server);

			const result = await listResources();

			expect(result.resources).toHaveLength(2);
			expect(result.resources?.[0]).toEqual({
				uri: "datasource:///ds-123",
				name: "Sales Data",
				description: "Sales data for the current year",
				mimeType: "text/plain",
			});
			expect(result.resources?.[1]).toEqual({
				uri: "datasource:///ds-456",
				name: "Customer Data",
				description: "Customer information and demographics",
				mimeType: "text/plain",
			});
		});

		describe("Read Resource", () => {
			it("should return resource content for valid datasource URI", async () => {
				await server.init();

				const result = await server.readResource({
					method: "resources/read",
					params: { uri: "datasource:///ds-123" },
				});

				expect(result.contents).toHaveLength(1);
				expect(result.contents[0]).toEqual({
					uri: "datasource:///ds-123",
					mimeType: "text/plain",
					text: expect.stringContaining("Sales data for the current year"),
				});
				expect(result.contents[0].text).toContain(
					"The id of the datasource is ds-123",
				);
				expect(result.contents[0].text).toContain(
					"Use ThoughtSpot's getRelevantQuestions tool",
				);
			});

			it("should return resource content for second datasource", async () => {
				await server.init();

				const result = await server.readResource({
					method: "resources/read",
					params: { uri: "datasource:///ds-456" },
				});

				expect(result.contents).toHaveLength(1);
				expect(result.contents[0]).toEqual({
					uri: "datasource:///ds-456",
					mimeType: "text/plain",
					text: expect.stringContaining(
						"Customer information and demographics",
					),
				});
				expect(result.contents[0].text).toContain(
					"The id of the datasource is ds-456",
				);
				expect(result.contents[0].text).toContain(
					"Use ThoughtSpot's getRelevantQuestions tool",
				);
			});

			it("should throw 404 error for invalid datasource URI format", async () => {
				await server.init();

				await expect(
					server.readResource({
						method: "resources/read",
						params: { uri: "invalid-uri" },
					}),
				).rejects.toThrow("Datasource not found");
			});

			it("should throw 400 error for URI without datasource ID", async () => {
				await server.init();

				await expect(
					server.readResource({
						method: "resources/read",
						params: { uri: "datasource:///" },
					}),
				).rejects.toThrow("Invalid datasource uri");
			});

			it("should throw 404 error for non-existent datasource", async () => {
				await server.init();

				await expect(
					server.readResource({
						method: "resources/read",
						params: { uri: "datasource:///non-existent-id" },
					}),
				).rejects.toThrow("Datasource not found");
			});

			it("should throw 404 error for malformed URI", async () => {
				await server.init();

				await expect(
					server.readResource({
						method: "resources/read",
						params: { uri: "datasource://" },
					}),
				).rejects.toThrow("Datasource not found");
			});

			it("should throw 400 error for empty URI", async () => {
				await server.init();

				await expect(
					server.readResource({
						method: "resources/read",
						params: { uri: "" },
					}),
				).rejects.toThrow("Invalid datasource uri");
			});

			it("should use cached datasources for resource lookup", async () => {
				await server.init();

				// First call should fetch from service
				await server.readResource({
					method: "resources/read",
					params: { uri: "datasource:///ds-123" },
				});
				const mockGetClient = vi.mocked(thoughtspotClient.ThoughtSpotClient);
				const mockClientInstance = mockGetClient.mock.results[0].value;
				expect(mockClientInstance.searchMetadata).toHaveBeenCalledTimes(1);

				// Second call should use cached data
				await server.readResource({
					method: "resources/read",
					params: { uri: "datasource:///ds-456" },
				});
				expect(mockClientInstance.searchMetadata).toHaveBeenCalledTimes(1);
			});
		});
	});

	describe("getDataSourceSuggestions Tool", () => {
		it("should return data source suggestions successfully", async () => {
			// Mock getDataSourceSuggestions method
			vi.spyOn(thoughtspotClient, "ThoughtSpotClient").mockReturnValue({
				getSessionInfo: vi.fn().mockResolvedValue({
					clusterId: "test-cluster-123",
					clusterName: "test-cluster",
					releaseVersion: "10.13.0",
					userGUID: "test-user-123",
					configInfo: {
						mixpanelConfig: {
							devSdkKey: "test-dev-token",
							prodSdkKey: "test-prod-token",
							production: false,
						},
						selfClusterName: "test-cluster",
						selfClusterId: "test-cluster-123",
					},
					userName: "test-user",
					currentOrgId: "test-org",
					privileges: ["DATADOWNLOADING"],
					enableSpotterDataSourceDiscovery: true,
				}),
				getDataSourceSuggestions: vi.fn().mockResolvedValue({
					data_sources: [
						{
							confidence: 0.85,
							details: {
								description: "Sales data for the current year",
								data_source_name: "Sales Data",
								data_source_identifier: "ds-123",
							},
							reasoning:
								"This data source contains sales information relevant to your query",
						},
						{
							confidence: 0.75,
							details: {
								description: "Revenue analysis data",
								data_source_name: "Revenue Data",
								data_source_identifier: "ds-456",
							},
							reasoning: "This data source contains revenue information",
						},
					],
				}),
				instanceUrl: "https://test.thoughtspot.cloud",
			} as any);

			await server.init();
			const { callTool } = connect(server);

			const result = await callTool("getDataSourceSuggestions", {
				query: "show me sales revenue data",
			});

			expect(result.isError).toBeUndefined();

			const suggestionsData = JSON.parse((result.content as any[])[0].text);
			expect(suggestionsData).toHaveLength(2);
			expect(suggestionsData[0]).toEqual({
				header: {
					description: "Sales data for the current year",
					displayName: "Sales Data",
					guid: "ds-123",
				},
				confidence: 0.85,
				llmReasoning:
					"This data source contains sales information relevant to your query",
			});
			expect(suggestionsData[1]).toEqual({
				header: {
					description: "Revenue analysis data",
					displayName: "Revenue Data",
					guid: "ds-456",
				},
				confidence: 0.75,
				llmReasoning: "This data source contains revenue information",
			});
		});

		it("should handle empty data source suggestions", async () => {
			// Mock empty response
			vi.spyOn(thoughtspotClient, "ThoughtSpotClient").mockReturnValue({
				getSessionInfo: vi.fn().mockResolvedValue({
					clusterId: "test-cluster-123",
					clusterName: "test-cluster",
					releaseVersion: "10.13.0",
					userGUID: "test-user-123",
					configInfo: {
						mixpanelConfig: {
							devSdkKey: "test-dev-token",
							prodSdkKey: "test-prod-token",
							production: false,
						},
						selfClusterName: "test-cluster",
						selfClusterId: "test-cluster-123",
					},
					userName: "test-user",
					currentOrgId: "test-org",
					privileges: ["DATADOWNLOADING"],
					enableSpotterDataSourceDiscovery: true,
				}),
				getDataSourceSuggestions: vi.fn().mockResolvedValue({
					dataSources: [],
				}),
				instanceUrl: "https://test.thoughtspot.cloud",
			} as any);

			await server.init();
			const { callTool } = connect(server);

			const result = await callTool("getDataSourceSuggestions", {
				query: "nonexistent data query",
			});

			expect(result.isError).toBe(true);
			expect((result.content as any[])[0].text).toBe(
				"ERROR: No data source suggestions found",
			);
		});

		it("should handle single data source suggestion", async () => {
			// Mock single suggestion response
			vi.spyOn(thoughtspotClient, "ThoughtSpotClient").mockReturnValue({
				getSessionInfo: vi.fn().mockResolvedValue({
					clusterId: "test-cluster-123",
					clusterName: "test-cluster",
					releaseVersion: "10.13.0",
					userGUID: "test-user-123",
					configInfo: {
						mixpanelConfig: {
							devSdkKey: "test-dev-token",
							prodSdkKey: "test-prod-token",
							production: false,
						},
						selfClusterName: "test-cluster",
						selfClusterId: "test-cluster-123",
					},
					userName: "test-user",
					currentOrgId: "test-org",
					privileges: ["DATADOWNLOADING"],
					enableSpotterDataSourceDiscovery: true,
				}),
				getDataSourceSuggestions: vi.fn().mockResolvedValue({
					data_sources: [
						{
							confidence: 0.95,
							details: {
								description: "Customer analytics data",
								data_source_name: "Customer Data",
								data_source_identifier: "ds-789",
							},
							reasoning: "Perfect match for customer-related queries",
						},
					],
				}),
				instanceUrl: "https://test.thoughtspot.cloud",
			} as any);

			await server.init();
			const { callTool } = connect(server);

			const result = await callTool("getDataSourceSuggestions", {
				query: "customer analytics",
			});

			expect(result.isError).toBeUndefined();

			const suggestionsData = JSON.parse((result.content as any[])[0].text);
			expect(suggestionsData).toHaveLength(1);
			expect(suggestionsData[0].header.guid).toBe("ds-789");
			expect(suggestionsData[0].confidence).toBe(0.95);
		});
	});

	describe("Create Analysis Session Tool", () => {
		it("should create a session and return analytical_session_id", async () => {
			vi.spyOn(thoughtspotClient, "ThoughtSpotClient").mockReturnValue({
				getSessionInfo: vi.fn().mockResolvedValue({
					clusterId: "test-cluster-123",
					clusterName: "test-cluster",
					releaseVersion: "10.13.0.cl-110",
					userGUID: "test-user-123",
					configInfo: {
						mixpanelConfig: {
							devSdkKey: "test-dev-token",
							prodSdkKey: "test-prod-token",
							production: false,
						},
						selfClusterName: "test-cluster",
						selfClusterId: "test-cluster-123",
						enableSpotterDataSourceDiscovery: true,
					},
					userName: "test-user",
					currentOrgId: "test-org",
					privileges: ["DATADOWNLOADING"],
				}),
				createSpotter3Conversation: vi.fn().mockResolvedValue({
					conversation_id: "conv-abc-123",
				}),
				instanceUrl: "https://test.thoughtspot.cloud",
			} as any);

			await server.init();
			const { callTool } = connect(server);

			const result = await callTool("create_analysis_session", {});

			expect(result.isError).toBeUndefined();
			expect((result.structuredContent as any).analytical_session_id).toBe(
				"conv-abc-123",
			);
		});

		it("should create a session with a data_source_id", async () => {
			const mockCreateAgentConversationWithAutoMode = vi
				.fn()
				.mockResolvedValue({
					conversation_id: "conv-with-ds-456",
				});

			vi.spyOn(thoughtspotClient, "ThoughtSpotClient").mockReturnValue({
				getSessionInfo: vi.fn().mockResolvedValue({
					clusterId: "test-cluster-123",
					clusterName: "test-cluster",
					releaseVersion: "10.13.0.cl-110",
					userGUID: "test-user-123",
					configInfo: {
						mixpanelConfig: {
							devSdkKey: "test-dev-token",
							prodSdkKey: "test-prod-token",
							production: false,
						},
						selfClusterName: "test-cluster",
						selfClusterId: "test-cluster-123",
						enableSpotterDataSourceDiscovery: true,
					},
					userName: "test-user",
					currentOrgId: "test-org",
					privileges: ["DATADOWNLOADING"],
				}),
				createSpotter3Conversation: mockCreateAgentConversationWithAutoMode,
				instanceUrl: "https://test.thoughtspot.cloud",
			} as any);

			await server.init();
			const { callTool } = connect(server);

			const result = await callTool("create_analysis_session", {
				data_source_id: "ds-123",
			});

			expect(result.isError).toBeUndefined();
			expect((result.structuredContent as any).analytical_session_id).toBe(
				"conv-with-ds-456",
			);
			expect(mockCreateAgentConversationWithAutoMode).toHaveBeenCalledWith({
				isSpotterDataSourceDiscoveryEnabled: true,
				isSpotterChatHistoryEnabled: false,
				dataSourceId: "ds-123",
			});
		});

		describe("when data source discovery is disabled", () => {
			// `enableSpotterDataSourceDiscovery` absent counts as disabled too.
			function mockClient(discovery: boolean | undefined) {
				const createConversation = vi
					.fn()
					.mockResolvedValue({ conversation_id: "conv-ds-789" });
				const getSessionInfo = vi.fn().mockResolvedValue({
					clusterId: "test-cluster-123",
					clusterName: "test-cluster",
					releaseVersion: "10.13.0.cl-110",
					userGUID: "test-user-123",
					configInfo: {
						mixpanelConfig: {
							devSdkKey: "test-dev-token",
							prodSdkKey: "test-prod-token",
							production: false,
						},
						selfClusterName: "test-cluster",
						selfClusterId: "test-cluster-123",
						enableSpotterDataSourceDiscovery: discovery,
					},
					userName: "test-user",
					currentOrgId: "test-org",
					privileges: [],
				});
				vi.spyOn(thoughtspotClient, "ThoughtSpotClient").mockReturnValue({
					getSessionInfo,
					createSpotter3Conversation: createConversation,
					instanceUrl: "https://test.thoughtspot.cloud",
				} as any);
				return { createConversation, getSessionInfo };
			}

			it.each([false, undefined])(
				"rejects a session with no data_source_id without creating a conversation (discovery=%s)",
				async (discovery) => {
					const { createConversation } = mockClient(discovery);
					await server.init();
					const { callTool } = connect(server);

					const result = await callTool("create_analysis_session", {});

					expect(result.isError).toBe(true);
					expect((result.content as any)[0].text).toContain(
						"`data_source_id` is required",
					);
					expect((result.content as any)[0].text).toContain("search_objects");
					expect(createConversation).not.toHaveBeenCalled();
				},
			);

			it("repairs session info before the check when the connect-time fetch failed", async () => {
				const { createConversation, getSessionInfo } = mockClient(false);
				// The connect-time fetch fails, which would leave discovery reading as on.
				getSessionInfo.mockRejectedValueOnce(new Error("transient"));
				await server.init();
				const { callTool } = connect(server);

				const result = await callTool("create_analysis_session", {});

				expect(getSessionInfo).toHaveBeenCalledTimes(2);
				expect(result.isError).toBe(true);
				expect(createConversation).not.toHaveBeenCalled();
			});

			it("creates a worksheet-context session when data_source_id is given", async () => {
				const { createConversation } = mockClient(false);
				await server.init();
				const { callTool } = connect(server);

				const result = await callTool("create_analysis_session", {
					data_source_id: "ds-123",
				});

				expect(result.isError).toBeUndefined();
				expect((result.structuredContent as any).analytical_session_id).toBe(
					"conv-ds-789",
				);
				expect(createConversation).toHaveBeenCalledWith({
					isSpotterDataSourceDiscoveryEnabled: false,
					isSpotterChatHistoryEnabled: false,
					dataSourceId: "ds-123",
				});
			});
		});

		describe("SpotterX routing", () => {
			function setup({
				apiVersion = "beta",
				isSpotterXEnabled = true,
				discovery = true,
				createSpotterX = vi
					.fn()
					.mockResolvedValue({ conversation_id: "conv-x-1" }),
			}: {
				apiVersion?: string;
				isSpotterXEnabled?: boolean;
				discovery?: boolean;
				createSpotterX?: ReturnType<typeof vi.fn>;
			} = {}) {
				const createSpotter3 = vi
					.fn()
					.mockResolvedValue({ conversation_id: "conv-3-1" });
				vi.spyOn(thoughtspotClient, "ThoughtSpotClient").mockReturnValue({
					getSessionInfo: vi.fn().mockResolvedValue({
						clusterId: "test-cluster-123",
						clusterName: "test-cluster",
						releaseVersion: "10.13.0.cl-110",
						userGUID: "test-user-123",
						configInfo: {
							mixpanelConfig: {
								devSdkKey: "test-dev-token",
								prodSdkKey: "test-prod-token",
								production: false,
							},
							selfClusterName: "test-cluster",
							selfClusterId: "test-cluster-123",
							enableSpotterDataSourceDiscovery: discovery,
							isSpotterXEnabled,
						},
						userName: "test-user",
						currentOrgId: "test-org",
						privileges: [],
					}),
					createSpotter3Conversation: createSpotter3,
					createSpotterXConversation: createSpotterX,
					tenantId: "test-cluster-123",
					orgId: "test-org",
					userId: "test-user-123",
					instanceUrl: "https://test.thoughtspot.cloud",
				} as any);
				const testServer = new MCPServer({
					props: { ...mockProps, apiVersion },
					env: {} as any,
				});
				return { testServer, createSpotter3, createSpotterX };
			}

			it("creates a SpotterX conversation with data source context", async () => {
				const { testServer, createSpotter3, createSpotterX } = setup();
				await testServer.init();

				const result = await connect(testServer).callTool(
					"create_analysis_session",
					{ data_source_id: "ds-123" },
				);

				expect(result.isError).toBeUndefined();
				expect((result.structuredContent as any).analytical_session_id).toBe(
					"conv-x-1",
				);
				expect(createSpotterX).toHaveBeenCalledWith({
					isSpotterDataSourceDiscoveryEnabled: true,
					isSpotterChatHistoryEnabled: false,
					dataSourceId: "ds-123",
				});
				expect(createSpotter3).not.toHaveBeenCalled();
			});

			it.each([
				{ apiVersion: "beta", isSpotterXEnabled: false },
				{ apiVersion: "latest", isSpotterXEnabled: true },
			])(
				"uses Spotter 3 when apiVersion=$apiVersion, isSpotterXEnabled=$isSpotterXEnabled",
				async ({ apiVersion, isSpotterXEnabled }) => {
					const { testServer, createSpotter3, createSpotterX } = setup({
						apiVersion,
						isSpotterXEnabled,
					});
					await testServer.init();

					const result = await connect(testServer).callTool(
						"create_analysis_session",
						{},
					);

					expect((result.structuredContent as any).analytical_session_id).toBe(
						"conv-3-1",
					);
					expect(createSpotterX).not.toHaveBeenCalled();
				},
			);

			it("allows a session without data_source_id when discovery is disabled", async () => {
				const { testServer, createSpotterX } = setup({ discovery: false });
				await testServer.init();

				const result = await connect(testServer).callTool(
					"create_analysis_session",
					{},
				);

				expect(result.isError).toBeUndefined();
				expect((result.structuredContent as any).analytical_session_id).toBe(
					"conv-x-1",
				);
				expect(createSpotterX).toHaveBeenCalledWith(
					expect.objectContaining({
						isSpotterDataSourceDiscoveryEnabled: false,
						dataSourceId: undefined,
					}),
				);
			});

			it("returns an auth-expired error on 401 and rethrows other errors", async () => {
				const createSpotterX = vi
					.fn()
					.mockRejectedValueOnce(
						new Error("createSpotterXConversation failed with status 401"),
					)
					.mockRejectedValueOnce(new Error("SpotterX unavailable"));
				const { testServer } = setup({ createSpotterX });
				await testServer.init();
				const request = {
					method: "tools/call" as const,
					params: { name: "create_analysis_session", arguments: {} },
				};

				const result = (await testServer.callCreateAnalysisSession(
					request,
					NOOP_METRICS_RECORDER,
				)) as any;
				expect(result.isError).toBe(true);
				expect((result.content[0] as any).text).toContain(
					"Your authentication has expired",
				);

				await expect(
					testServer.callCreateAnalysisSession(request, NOOP_METRICS_RECORDER),
				).rejects.toThrow("SpotterX unavailable");
			});
		});

		it("should handle error from service", async () => {
			vi.spyOn(thoughtspotClient, "ThoughtSpotClient").mockReturnValue({
				getSessionInfo: vi.fn().mockResolvedValue({
					clusterId: "test-cluster-123",
					clusterName: "test-cluster",
					releaseVersion: "10.13.0.cl-110",
					userGUID: "test-user-123",
					configInfo: {
						mixpanelConfig: {
							devSdkKey: "test-dev-token",
							prodSdkKey: "test-prod-token",
							production: false,
						},
						selfClusterName: "test-cluster",
						selfClusterId: "test-cluster-123",
						enableSpotterDataSourceDiscovery: true,
					},
					userName: "test-user",
					currentOrgId: "test-org",
					privileges: ["DATADOWNLOADING"],
				}),
				createSpotter3Conversation: vi
					.fn()
					.mockRejectedValue(new Error("Failed to create conversation")),
				instanceUrl: "https://test.thoughtspot.cloud",
			} as any);

			await server.init();

			await expect(
				server.callCreateAnalysisSession({
					method: "tools/call",
					params: { name: "create_analysis_session", arguments: {} },
				}),
			).rejects.toThrow("Failed to create conversation");
		});

		it("should return auth-expired error response when service throws 401 error", async () => {
			vi.spyOn(thoughtspotClient, "ThoughtSpotClient").mockReturnValue({
				getSessionInfo: vi.fn().mockResolvedValue({
					clusterId: "test-cluster-123",
					clusterName: "test-cluster",
					releaseVersion: "10.13.0.cl-110",
					userGUID: "test-user-123",
					configInfo: {
						mixpanelConfig: {
							devSdkKey: "test-dev-token",
							prodSdkKey: "test-prod-token",
							production: false,
						},
						selfClusterName: "test-cluster",
						selfClusterId: "test-cluster-123",
						enableSpotterDataSourceDiscovery: true,
					},
					userName: "test-user",
					currentOrgId: "test-org",
					privileges: ["DATADOWNLOADING"],
				}),
				createSpotter3Conversation: vi
					.fn()
					.mockRejectedValue(
						new Error("createSpotter3Conversation failed with status 401"),
					),
				instanceUrl: "https://test.thoughtspot.cloud",
			} as any);

			await server.init();

			const result = await server.callCreateAnalysisSession({
				method: "tools/call",
				params: { name: "create_analysis_session", arguments: {} },
			});

			expect(result.isError).toBe(true);
			expect((result.content[0] as any).text).toContain(
				"Your authentication has expired",
			);
		});
	});

	describe("Caching", () => {
		it("should cache datasources after first call", async () => {
			await server.init();
			const { listResources } = connect(server);

			// First call should fetch from service
			await listResources();
			const mockGetClient = vi.mocked(thoughtspotClient.ThoughtSpotClient);
			const mockClientInstance = mockGetClient.mock.results[0].value;
			expect(mockClientInstance.searchMetadata).toHaveBeenCalledTimes(1);

			// Second call should use cached data
			await listResources();
			expect(mockClientInstance.searchMetadata).toHaveBeenCalledTimes(1);
		});
	});

	describe("Send Session Message Tool", () => {
		let mockStorageService: {
			initializeConversation: ReturnType<typeof vi.fn>;
			appendMessages: ReturnType<typeof vi.fn>;
			getNewMessages: ReturnType<typeof vi.fn>;
			getSessionState: ReturnType<typeof vi.fn>;
			updateMetadata: ReturnType<typeof vi.fn>;
		};
		let mockSendAgentConversationMessageStreaming: ReturnType<typeof vi.fn>;

		beforeEach(() => {
			mockStorageService = {
				initializeConversation: vi.fn().mockResolvedValue(undefined),
				appendMessages: vi.fn().mockResolvedValue(undefined),
				getNewMessages: vi
					.fn()
					.mockResolvedValue({ messages: [], isDone: true }),
				getSessionState: vi.fn().mockResolvedValue(null),
				updateMetadata: vi.fn().mockResolvedValue(undefined),
			};
			vi.spyOn(server as any, "getStorageService").mockReturnValue(
				mockStorageService,
			);

			mockSendAgentConversationMessageStreaming = vi
				.spyOn(ThoughtSpotService.prototype, "sendSpotter3MessageStreaming")
				.mockResolvedValue(undefined) as unknown as ReturnType<typeof vi.fn>;
		});

		it("should send a message and return success", async () => {
			await server.init();
			const { callTool } = connect(server);

			const result = await callTool("send_session_message", {
				analytical_session_id: "conv-abc-123",
				message: "What is the total revenue?",
			});

			expect(result.isError).toBeUndefined();
			expect((result.structuredContent as any).success).toBe(true);
			expect(mockStorageService.initializeConversation).toHaveBeenCalledWith(
				"conv-abc-123",
			);
			expect(mockSendAgentConversationMessageStreaming).toHaveBeenCalledWith(
				"conv-abc-123",
				"What is the total revenue?",
				SpotterResponseFormat.SIMPLIFIED,
				expect.any(Function),
				undefined,
				false,
				false,
			);
		});

		it("should pass additional_context to the service", async () => {
			await server.init();
			const { callTool } = connect(server);

			await callTool("send_session_message", {
				analytical_session_id: "conv-abc-123",
				message: "Compare revenue by region",
				additional_context: "The user is focused on North America",
			});

			expect(mockSendAgentConversationMessageStreaming).toHaveBeenCalledWith(
				"conv-abc-123",
				"Compare revenue by region",
				SpotterResponseFormat.SIMPLIFIED,
				expect.any(Function),
				"The user is focused on North America",
				false,
				false,
			);
		});

		it("should return error when conversation is already in progress", async () => {
			mockStorageService.initializeConversation.mockRejectedValue(
				new Error("Conversation already exists and is not marked done"),
			);

			await server.init();
			const { callTool } = connect(server);

			const result = await callTool("send_session_message", {
				analytical_session_id: "conv-abc-123",
				message: "Follow-up question",
			});

			expect(result.isError).toBe(true);
			expect((result.content as any[])[0].text).toContain(
				"ERROR: The analytical session has an ongoing response",
			);
		});

		it("should close out the conversation when sending the message fails", async () => {
			mockSendAgentConversationMessageStreaming.mockRejectedValue(
				new Error("Spotter stream failed"),
			);

			await server.init();

			await expect(
				server.callSendSessionMessage({
					method: "tools/call",
					params: {
						name: "send_session_message",
						arguments: {
							analytical_session_id: "conv-abc-123",
							message: "What is the total revenue?",
						},
					},
				}),
			).rejects.toThrow("Spotter stream failed");

			// The conversation must be marked done so clients don't poll forever.
			expect(mockStorageService.appendMessages).toHaveBeenCalledWith(
				"conv-abc-123",
				[
					{
						is_thinking: false,
						type: "text",
						text: "Something went wrong",
					},
				],
				true,
			);
		});

		it("should still throw when closing out the conversation fails", async () => {
			mockSendAgentConversationMessageStreaming.mockRejectedValue(
				new Error("Spotter stream failed"),
			);
			mockStorageService.appendMessages.mockRejectedValue(
				new Error("Storage write failed"),
			);

			await server.init();

			await expect(
				server.callSendSessionMessage({
					method: "tools/call",
					params: {
						name: "send_session_message",
						arguments: {
							analytical_session_id: "conv-abc-123",
							message: "What is the total revenue?",
						},
					},
				}),
			).rejects.toThrow("Spotter stream failed");

			expect(mockStorageService.appendMessages).toHaveBeenCalledWith(
				"conv-abc-123",
				[
					{
						is_thinking: false,
						type: "text",
						text: "Something went wrong",
					},
				],
				true,
			);
		});

		describe("SpotterX routing", () => {
			let mockSendSpotterX: ReturnType<typeof vi.fn>;
			let mockCreateBachSession: ReturnType<typeof vi.fn>;
			const newBachSession = { transactionId: "txn-1", generationNumber: "3" };

			function setup({
				apiVersion = "beta",
				isSpotterXEnabled = true,
				enableRawSessionUpdates = true,
				suppressIframes = false,
			}: {
				apiVersion?: string;
				isSpotterXEnabled?: boolean;
				enableRawSessionUpdates?: boolean;
				suppressIframes?: boolean;
			} = {}) {
				vi.spyOn(thoughtspotClient, "ThoughtSpotClient").mockReturnValue({
					getSessionInfo: vi.fn().mockResolvedValue({
						clusterId: "test-cluster-123",
						clusterName: "test-cluster",
						releaseVersion: "10.13.0.cl-110",
						userGUID: "test-user-123",
						configInfo: {
							mixpanelConfig: {
								devSdkKey: "test-dev-token",
								prodSdkKey: "test-prod-token",
								production: false,
							},
							selfClusterName: "test-cluster",
							selfClusterId: "test-cluster-123",
							enableSpotterDataSourceDiscovery: true,
							isSpotterXEnabled,
						},
						userName: "test-user",
						currentOrgId: "test-org",
						privileges: [],
					}),
					instanceUrl: "https://test.thoughtspot.cloud",
				} as any);
				const testServer = new MCPServer({
					props: {
						...mockProps,
						apiVersion,
						enableRawSessionUpdates,
						suppressIframes,
					},
					env: {} as any,
				});
				vi.spyOn(testServer as any, "getStorageService").mockReturnValue(
					mockStorageService,
				);
				return testServer;
			}

			const sendRequest = (args: Record<string, unknown>) => ({
				method: "tools/call" as const,
				params: { name: "send_session_message", arguments: args },
			});

			beforeEach(() => {
				mockSendSpotterX = vi
					.spyOn(ThoughtSpotService.prototype, "sendSpotterXMessageStreaming")
					.mockResolvedValue(undefined) as unknown as ReturnType<typeof vi.fn>;
				mockCreateBachSession = vi
					.spyOn(ThoughtSpotService.prototype, "createBachPinboardSession")
					.mockResolvedValue(newBachSession) as unknown as ReturnType<
					typeof vi.fn
				>;
			});

			it("sends the message to SpotterX with the raw format and a new dashboard BACH session", async () => {
				const testServer = setup();
				await testServer.init();

				const result = await connect(testServer).callTool(
					"send_session_message",
					{
						analytical_session_id: "conv-x-1",
						message: "Compare revenue by region",
						additional_context: "Focus on North America",
						dashboard_id: "lb-456",
					},
				);

				expect(result.isError).toBeUndefined();
				expect((result.structuredContent as any).success).toBe(true);
				expect(mockStorageService.initializeConversation).toHaveBeenCalledWith(
					"conv-x-1",
				);
				expect(mockSendSpotterX).toHaveBeenCalledWith(
					"conv-x-1",
					"Compare revenue by region",
					SpotterResponseFormat.RAW,
					expect.any(Function),
					"Focus on North America",
					false,
					{ liveboardId: "lb-456", bachSession: newBachSession },
					// This user has no data-download privilege, so files are not announced.
					false,
				);
				expect(mockCreateBachSession).toHaveBeenCalledWith("lb-456");
				expect(mockStorageService.updateMetadata).toHaveBeenCalledWith(
					"conv-x-1",
					{ liveboardBachSessions: { "lb-456": newBachSession } },
				);
				expect(
					mockSendAgentConversationMessageStreaming,
				).not.toHaveBeenCalled();
			});

			it("reuses the BACH session stored in the chat state for the same dashboard", async () => {
				const storedSession = {
					transactionId: "txn-old",
					generationNumber: "2",
				};
				mockStorageService.getSessionState.mockResolvedValue({
					liveboardBachSessions: { "lb-456": storedSession },
				});
				const testServer = setup();
				await testServer.init();

				await testServer.callSendSessionMessage(
					sendRequest({
						analytical_session_id: "conv-x-1",
						message: "Hi",
						dashboard_id: "lb-456",
					}),
				);

				expect(mockStorageService.getSessionState).toHaveBeenCalledWith(
					"conv-x-1",
				);
				expect(mockCreateBachSession).not.toHaveBeenCalled();
				expect(mockStorageService.updateMetadata).not.toHaveBeenCalled();
				expect(mockSendSpotterX.mock.calls[0][6]).toEqual({
					liveboardId: "lb-456",
					bachSession: storedSession,
				});
			});

			it("keeps sessions for other dashboards when storing a new one", async () => {
				const otherSession = {
					transactionId: "txn-other",
					generationNumber: "5",
				};
				mockStorageService.getSessionState.mockResolvedValue({
					liveboardBachSessions: { "lb-other": otherSession },
				});
				const testServer = setup();
				await testServer.init();

				await testServer.callSendSessionMessage(
					sendRequest({
						analytical_session_id: "conv-x-1",
						message: "Hi",
						dashboard_id: "lb-456",
					}),
				);

				expect(mockCreateBachSession).toHaveBeenCalledWith("lb-456");
				expect(mockStorageService.updateMetadata).toHaveBeenCalledWith(
					"conv-x-1",
					{
						liveboardBachSessions: {
							"lb-other": otherSession,
							"lb-456": newBachSession,
						},
					},
				);
			});

			it("closes out the conversation and rethrows when creating the BACH session fails", async () => {
				mockCreateBachSession.mockRejectedValue(
					new Error("bach create failed"),
				);
				const testServer = setup();
				await testServer.init();

				await expect(
					testServer.callSendSessionMessage(
						sendRequest({
							analytical_session_id: "conv-x-1",
							message: "Hi",
							dashboard_id: "lb-456",
						}),
					),
				).rejects.toThrow("bach create failed");

				expect(mockSendSpotterX).not.toHaveBeenCalled();
				expect(mockStorageService.appendMessages).toHaveBeenCalledWith(
					"conv-x-1",
					[{ is_thinking: false, type: "text", text: "Something went wrong" }],
					true,
				);
			});

			it("passes the simplified format and suppress-iframes flag through", async () => {
				const testServer = setup({
					enableRawSessionUpdates: false,
					suppressIframes: true,
				});
				await testServer.init();

				await testServer.callSendSessionMessage(
					sendRequest({ analytical_session_id: "conv-x-1", message: "Hi" }),
				);

				expect(mockSendSpotterX).toHaveBeenCalledWith(
					"conv-x-1",
					"Hi",
					SpotterResponseFormat.SIMPLIFIED,
					expect.any(Function),
					undefined,
					true,
					undefined,
					// This user has no data-download privilege, so files are not announced.
					false,
				);
			});

			it("binds the storage service when appending streamed messages", async () => {
				const testServer = setup();
				await testServer.init();

				await testServer.callSendSessionMessage(
					sendRequest({ analytical_session_id: "conv-x-1", message: "Hi" }),
				);

				const append = mockSendSpotterX.mock.calls[0][3];
				await append("conv-x-1", [{ type: "text" }], true);
				expect(mockStorageService.appendMessages).toHaveBeenCalledWith(
					"conv-x-1",
					[{ type: "text" }],
					true,
				);
			});

			it.each([
				{ apiVersion: "beta", isSpotterXEnabled: false },
				{ apiVersion: "latest", isSpotterXEnabled: true },
			])(
				"uses Spotter 3 when apiVersion=$apiVersion, isSpotterXEnabled=$isSpotterXEnabled",
				async ({ apiVersion, isSpotterXEnabled }) => {
					const testServer = setup({ apiVersion, isSpotterXEnabled });
					await testServer.init();

					await testServer.callSendSessionMessage(
						sendRequest({ analytical_session_id: "conv-3-1", message: "Hi" }),
					);

					expect(mockSendAgentConversationMessageStreaming).toHaveBeenCalled();
					expect(mockSendSpotterX).not.toHaveBeenCalled();
				},
			);

			it("returns an error when the conversation is already in progress", async () => {
				mockStorageService.initializeConversation.mockRejectedValue(
					new Error("Conversation already exists and is not marked done"),
				);
				const testServer = setup();
				await testServer.init();

				const result = (await testServer.callSendSessionMessage(
					sendRequest({ analytical_session_id: "conv-x-1", message: "Hi" }),
				)) as any;

				expect(result.isError).toBe(true);
				expect(result.content[0].text).toContain(
					"ERROR: The analytical session has an ongoing response",
				);
				expect(mockSendSpotterX).not.toHaveBeenCalled();
			});

			it("closes out the conversation and rethrows when sending fails", async () => {
				mockSendSpotterX.mockRejectedValue(new Error("SpotterX stream failed"));
				const testServer = setup();
				await testServer.init();

				await expect(
					testServer.callSendSessionMessage(
						sendRequest({ analytical_session_id: "conv-x-1", message: "Hi" }),
					),
				).rejects.toThrow("SpotterX stream failed");

				expect(mockStorageService.appendMessages).toHaveBeenCalledWith(
					"conv-x-1",
					[{ is_thinking: false, type: "text", text: "Something went wrong" }],
					true,
				);
			});

			it("still rethrows the send error when closing out the conversation fails", async () => {
				mockSendSpotterX.mockRejectedValue(new Error("SpotterX stream failed"));
				mockStorageService.appendMessages.mockRejectedValue(
					new Error("Storage write failed"),
				);
				const testServer = setup();
				await testServer.init();

				await expect(
					testServer.callSendSessionMessage(
						sendRequest({ analytical_session_id: "conv-x-1", message: "Hi" }),
					),
				).rejects.toThrow("SpotterX stream failed");
				expect(mockStorageService.appendMessages).toHaveBeenCalled();
			});
		});
	});

	describe("Get Session Updates Tool", () => {
		let mockStorageService: {
			initializeConversation: ReturnType<typeof vi.fn>;
			appendMessages: ReturnType<typeof vi.fn>;
			getNewMessages: ReturnType<typeof vi.fn>;
		};

		beforeEach(() => {
			vi.useFakeTimers();
			mockStorageService = {
				initializeConversation: vi.fn().mockResolvedValue(undefined),
				appendMessages: vi.fn().mockResolvedValue(undefined),
				getNewMessages: vi
					.fn()
					.mockResolvedValue({ messages: [], isDone: true }),
			};
			vi.spyOn(server as any, "getStorageService").mockReturnValue(
				mockStorageService,
			);
		});

		afterEach(() => {
			vi.useRealTimers();
		});

		it("should return session updates when done", async () => {
			const messages = [
				{
					type: "text" as const,
					is_thinking: false,
					text: "The total revenue is $1,000,000",
				},
			];
			mockStorageService.getNewMessages.mockResolvedValue({
				messages,
				isDone: true,
			});

			await server.init();
			const { callTool } = connect(server);

			const result = await callTool("get_session_updates", {
				analytical_session_id: "conv-abc-123",
			});

			expect(result.isError).toBeUndefined();
			expect((result.structuredContent as any).is_done).toBe(true);
			expect((result.structuredContent as any).session_updates).toEqual(
				messages,
			);
		});

		it("should return empty updates when not done and no messages", async () => {
			mockStorageService.getNewMessages.mockResolvedValue({
				messages: [],
				isDone: false,
			});

			await server.init();
			const { callTool } = connect(server);

			const resultPromise = callTool("get_session_updates", {
				analytical_session_id: "conv-abc-123",
			});
			await vi.runAllTimersAsync();
			const result = await resultPromise;

			expect(result.isError).toBeUndefined();
			expect((result.structuredContent as any).is_done).toBe(false);
			expect((result.structuredContent as any).session_updates).toEqual([]);
		});

		it("should accumulate messages across multiple polls", async () => {
			const firstMessages = [
				{ type: "text" as const, is_thinking: true, text: "Thinking..." },
			];
			const secondMessages = [
				{
					type: "text" as const,
					is_thinking: false,
					text: "Here is the answer",
				},
			];

			mockStorageService.getNewMessages
				.mockResolvedValueOnce({ messages: firstMessages, isDone: false })
				.mockResolvedValue({ messages: secondMessages, isDone: true });

			await server.init();
			const { callTool } = connect(server);

			const resultPromise = callTool("get_session_updates", {
				analytical_session_id: "conv-abc-123",
			});
			await vi.runAllTimersAsync();
			const result = await resultPromise;

			expect(result.isError).toBeUndefined();
			expect((result.structuredContent as any).is_done).toBe(true);
			expect((result.structuredContent as any).session_updates).toEqual([
				...firstMessages,
				...secondMessages,
			]);
		});

		it("should return answer type updates", async () => {
			const answerMessage = {
				type: "answer" as const,
				is_thinking: false,
				answer_id: '{"session_id":"sess-123","gen_no":1}',
				answer_title: "Revenue by Region",
				answer_query: "revenue by region",
				iframe_url:
					"https://test.thoughtspot.cloud/#/embed/answer?sessionId=sess-123",
			};
			mockStorageService.getNewMessages.mockResolvedValue({
				messages: [answerMessage],
				isDone: true,
			});

			await server.init();
			const { callTool } = connect(server);

			const result = await callTool("get_session_updates", {
				analytical_session_id: "conv-abc-123",
			});

			expect(result.isError).toBeUndefined();
			expect((result.structuredContent as any).is_done).toBe(true);
			expect(
				(result.structuredContent as any).session_updates[0],
			).toMatchObject(answerMessage);
		});
	});

	/**
	 * Stub the dashboard job's collaborators: a SpotterViz service whose stream yields `frames`,
	 * and an in-memory storage that merges metadata like the Durable Object does.
	 */
	function stubDashboardWork(
		opts: {
			frames?: string[];
			metadata?: Record<string, unknown>;
			locked?: boolean;
			sessionState?: Record<string, unknown>;
		} = {},
	) {
		const encoder = new TextEncoder();
		const sse = (eventType: string, data: Record<string, unknown>) =>
			`event: ${eventType}\ndata: ${JSON.stringify({ data })}\n\n`;
		const frames = opts.frames ?? [
			sse("control.action", {
				action: "lb_refresh",
				metadata: { new_gen_number: 3 },
			}),
			sse("message.end", { status: "completed", liveboard_updated: true }),
		];
		const service = {
			createSession: vi.fn(async ({ taskId, existingLiveboardId }) => {
				metadata.liveboardId = existingLiveboardId ?? "lb-new";
				return { spotterVizSessionId: taskId };
			}),
			openStream: vi.fn(async () => {
				const queue = [...frames];
				return {
					read: async () =>
						queue.length > 0
							? {
									done: false,
									value: encoder.encode(queue.shift() as string),
								}
							: { done: true, value: undefined },
					cancel: async () => {},
				};
			}),
			saveLiveboard: vi.fn(async () => ({
				liveboardId: metadata.liveboardId,
				liveboardUrl: `https://test.thoughtspot.cloud/#/insights/pinboard/${metadata.liveboardId}`,
			})),
		};
		const metadata: Record<string, unknown> = { ...opts.metadata };
		const storage = {
			metadata,
			initializeConversation: opts.locked
				? vi.fn().mockRejectedValue(new Error("409 already running"))
				: vi.fn().mockResolvedValue(undefined),
			getMetadata: vi.fn(async () => ({ ...metadata })),
			updateMetadata: vi.fn(async (_id: string, values: object) => {
				Object.assign(metadata, values);
				return { ...metadata };
			}),
			appendMessages: vi.fn().mockResolvedValue(undefined),
			// Other keys (other tasks, dashboard locks); the task under test lives in `metadata`.
			sessionState: { ...opts.sessionState } as Record<string, unknown>,
			getSessionState: vi.fn(async (id: string) =>
				id in storage.sessionState ? storage.sessionState[id] : null,
			),
			putSessionState: vi.fn(async (id: string, value: unknown) => {
				storage.sessionState[id] = value;
			}),
		};
		vi.spyOn(
			MCPServer.prototype as any,
			"getSpotterVizService",
		).mockResolvedValue(service);
		vi.spyOn(MCPServer.prototype as any, "getStorageService").mockResolvedValue(
			storage,
		);
		return { service, storage, sse };
	}

	describe("Modify Dashboard Tool", () => {
		it("modifies a dashboard and reports a completed result", async () => {
			const { service } = stubDashboardWork();
			await server.init();
			const { callTool } = connect(server);

			const result: any = await callTool("modify_dashboard", {
				dashboard_id: "lb-1",
				instructions: "Use a dark theme and put the KPIs on top",
			});

			expect(result.isError).toBeUndefined();
			expect(result.structuredContent.status).toBe("completed");
			expect(result.structuredContent.changes_applied).toBe(true);
			expect(result.structuredContent.dashboard_id).toBe("lb-1");
			expect(result.structuredContent.dashboard_url).toContain(
				"/#/insights/pinboard/lb-1",
			);
			expect(result.structuredContent.task_id).toMatch(/^[0-9a-f-]{36}$/);
			expect(result.structuredContent).not.toHaveProperty("link");
			expect(service.createSession).toHaveBeenCalledWith({
				taskId: result.structuredContent.task_id,
				existingLiveboardId: "lb-1",
			});
			expect(service.saveLiveboard).toHaveBeenCalledTimes(1);
			expect(service.saveLiveboard).toHaveBeenCalledWith({
				spotterVizSessionId: result.structuredContent.task_id,
				generationNumber: "3",
			});
		});

		it("surfaces a clarifying question as needs_input in `message`", async () => {
			// Aurora returns a perfectly successful turn that changed nothing when it needs more
			// detail. Reporting that as completed would tell the agent the work was done.
			const sse = (eventType: string, data: Record<string, unknown>) =>
				`event: ${eventType}\ndata: ${JSON.stringify({ data })}\n\n`;
			const { service } = stubDashboardWork({
				frames: [
					sse("message.delta", { content: "Which data source should I use?" }),
					sse("message.end", { status: "completed", liveboard_updated: false }),
				],
			});
			await server.init();
			const { callTool } = connect(server);

			const result: any = await callTool("modify_dashboard", {
				dashboard_id: "lb-1",
				instructions: "Add a chart",
			});

			expect(result.structuredContent.status).toBe("needs_input");
			expect(result.structuredContent.message).toBe(
				"Which data source should I use?",
			);
			expect(result.structuredContent).not.toHaveProperty("question");
			expect(result.structuredContent.changes_applied).toBe(false);
			expect(typeof result.structuredContent.task_id).toBe("string");
			expect(service.saveLiveboard).not.toHaveBeenCalled();
		});

		it("continues an existing task without opening a new session", async () => {
			const { service } = stubDashboardWork({
				metadata: { liveboardId: "lb-1", auroraSessionId: "a-1" },
			});
			await server.init();
			const { callTool } = connect(server);

			const result: any = await callTool("modify_dashboard", {
				dashboard_id: "lb-1",
				task_id: "task-1",
				instructions: "Use the sales model",
			});

			expect(result.structuredContent.status).toBe("completed");
			expect(result.structuredContent.task_id).toBe("task-1");
			expect(service.createSession).not.toHaveBeenCalled();
			expect(service.openStream).toHaveBeenCalledWith(
				expect.objectContaining({ taskId: "task-1" }),
			);
		});

		it("refuses a second change while another task is changing the same dashboard", async () => {
			const { service } = stubDashboardWork({
				sessionState: {
					"dashboard-lock:lb-1": { taskId: "task-running" },
					"task-running": { turnHeartbeatAt: Date.now(), turnOutcome: null },
				},
			});
			await server.init();
			const { callTool } = connect(server);

			const result: any = await callTool("modify_dashboard", {
				dashboard_id: "lb-1",
				instructions: "Add a KPI",
			});

			expect(result.isError).toBe(true);
			expect(result.content[0].text).toContain(
				"already being changed by another request (task_id task-running)",
			);
			expect(service.openStream).not.toHaveBeenCalled();
		});

		it("allows a new change once the previous task on the dashboard has finished", async () => {
			const { service } = stubDashboardWork({
				sessionState: {
					"dashboard-lock:lb-1": { taskId: "task-done" },
					"task-done": {
						turnHeartbeatAt: null,
						turnOutcome: { status: "completed" },
					},
				},
			});
			await server.init();
			const { callTool } = connect(server);

			const result: any = await callTool("modify_dashboard", {
				dashboard_id: "lb-1",
				instructions: "Add a KPI",
			});

			expect(result.structuredContent.status).toBe("completed");
			expect(service.openStream).toHaveBeenCalled();
		});

		it("reports a busy task as an error pointing at get_dashboard_status", async () => {
			stubDashboardWork({
				metadata: { liveboardId: "lb-1" },
				locked: true,
			});
			await server.init();
			const { callTool } = connect(server);

			const result: any = await callTool("modify_dashboard", {
				dashboard_id: "lb-1",
				task_id: "task-1",
				instructions: "Use a dark theme",
			});

			expect(result.isError).toBe(true);
			expect(result.content[0].text).toMatch(/get_dashboard_status/);
		});

		it("refuses to continue a task that belongs to a different dashboard", async () => {
			// Otherwise a mixed-up pair of ids would silently change the wrong dashboard.
			const { service } = stubDashboardWork({
				metadata: { liveboardId: "lb-OTHER" },
			});
			await server.init();
			const { callTool } = connect(server);

			const result: any = await callTool("modify_dashboard", {
				dashboard_id: "lb-1",
				task_id: "task-1",
				instructions: "Use a dark theme",
			});

			expect(result.isError).toBe(true);
			expect(result.content[0].text).toMatch(
				/belongs to a different dashboard/i,
			);
			expect(service.openStream).not.toHaveBeenCalled();
		});

		it("explains that an unresolvable task id has probably expired", async () => {
			stubDashboardWork();
			await server.init();
			const { callTool } = connect(server);

			const result: any = await callTool("modify_dashboard", {
				dashboard_id: "lb-1",
				task_id: "task-gone",
				instructions: "Use a dark theme",
			});

			expect(result.isError).toBe(true);
			expect(result.content[0].text).toMatch(/expired/i);
		});

		// Schema-level guardrails are asserted directly against the schemas in
		// test/servers/dashboard-schemas.spec.ts: a thrown ZodError cannot be observed through
		// mcp-testing-kit's callTool, which hangs on a JSON-RPC error response.
	});

	describe("Get Dashboard Status Tool", () => {
		it("returns the stored outcome of a finished task", async () => {
			stubDashboardWork({
				metadata: {
					liveboardId: "lb-1",
					turnOutcome: {
						status: "completed",
						liveboardUpdated: true,
						text: "Added a KPI row.",
						dashboardId: "lb-1",
						dashboardUrl:
							"https://test.thoughtspot.cloud/#/insights/pinboard/lb-1",
					},
				},
			});
			await server.init();
			const { callTool } = connect(server);

			const result: any = await callTool("get_dashboard_status", {
				task_id: "task-1",
			});

			expect(result.structuredContent).toEqual({
				status: "completed",
				task_id: "task-1",
				changes_applied: true,
				dashboard_id: "lb-1",
				dashboard_url:
					"https://test.thoughtspot.cloud/#/insights/pinboard/lb-1",
				message: "Added a KPI row.",
			});
		});

		it("reports a failed task's reason in `message`", async () => {
			stubDashboardWork({
				metadata: {
					turnOutcome: {
						status: "failed",
						liveboardUpdated: false,
						text: "",
						error: "It broke.",
					},
				},
			});
			await server.init();
			const { callTool } = connect(server);

			const result: any = await callTool("get_dashboard_status", {
				task_id: "task-1",
			});

			expect(result.isError).toBeUndefined();
			expect(result.structuredContent).toMatchObject({
				status: "failed",
				message: "It broke.",
			});
		});

		it("returns an error for an unknown task", async () => {
			stubDashboardWork();
			await server.init();
			const { callTool } = connect(server);

			const result: any = await callTool("get_dashboard_status", {
				task_id: "task-unknown",
			});

			expect(result.isError).toBe(true);
			expect(result.content[0].text).toMatch(/not found/i);
		});
	});

	describe("Create Dashboard Tool", () => {
		const mockClient = () =>
			new thoughtspotClient.ThoughtSpotClient({
				instanceUrl: "https://test.thoughtspot.cloud",
				token: "test-access-token",
				tenantId: "",
				orgId: "",
				userId: "",
			}) as any;

		const ANSWERS = [
			{
				answer_id: JSON.stringify({ session_id: "sess-123", gen_no: 1 }),
				title: "Total Revenue",
			},
			{
				answer_id: JSON.stringify({ session_id: "sess-456", gen_no: 2 }),
				title: "Revenue by Region",
			},
		];

		it("builds from answers, then organises, styles and saves by default", async () => {
			const fetchTML = vi
				.spyOn(ThoughtSpotService.prototype, "fetchTMLAndCreateLiveboard")
				.mockResolvedValue({
					url: "https://test.thoughtspot.cloud/#/insights/pinboard/lb-9",
					liveboardId: "lb-9",
					error: null,
				});
			const { service } = stubDashboardWork();

			await server.init();
			const { callTool } = connect(server);

			const result: any = await callTool("create_dashboard", {
				title: "Revenue Dashboard",
				answers: ANSWERS,
			});

			expect(result.isError).toBeUndefined();
			expect(result.structuredContent).toMatchObject({
				status: "completed",
				changes_applied: true,
				dashboard_id: "lb-9",
				dashboard_url:
					"https://test.thoughtspot.cloud/#/insights/pinboard/lb-9",
			});
			expect(result.structuredContent).not.toHaveProperty("link");
			expect(fetchTML).toHaveBeenCalledWith("Revenue Dashboard", [
				{
					title: "Total Revenue",
					session_identifier: "sess-123",
					generation_number: 1,
				},
				{
					title: "Revenue by Region",
					session_identifier: "sess-456",
					generation_number: 2,
				},
			]);
			expect(service.createSession).toHaveBeenCalledWith(
				expect.objectContaining({ existingLiveboardId: "lb-9" }),
			);
			expect(service.openStream).toHaveBeenCalledTimes(1);
			// The default prompt must actually ask for grouping, tabs and coherent styling.
			const prompt = service.openStream.mock.calls[0][0].message;
			expect(prompt).toMatch(/arranging the answers in groups/i);
			expect(prompt).toMatch(/create tabs if necessary/i);
			expect(prompt).toMatch(/coherent/i);
		});

		it("builds from the latest version of each Spotter 3 answer", async () => {
			const fetchTML = vi
				.spyOn(ThoughtSpotService.prototype, "fetchTMLAndCreateLiveboard")
				.mockResolvedValue({
					url: "https://test.thoughtspot.cloud/#/insights/pinboard/lb-9",
					liveboardId: "lb-9",
					error: null,
				});
			stubDashboardWork();
			mockClient().fetchSpotter3EditedMessageIds.mockResolvedValueOnce(
				new Set(["msg-edited", "msg-gone"]),
			);
			// The answers load in order: msg-edited, then msg-gone
			mockClient()
				.loadSpotter3Answer.mockResolvedValueOnce({
					sessionIdentifier: "sess-edited",
					generationNumber: 4,
				})
				.mockRejectedValueOnce(
					new ThoughtSpotApiError(404, "loadAgentConversationAnswer"),
				);

			await server.init();
			const { callTool } = connect(server);

			const result: any = await callTool("create_dashboard", {
				title: "Revenue Dashboard",
				answers: [
					{
						answer_id: JSON.stringify({
							session_id: "sess-123",
							gen_no: 1,
							conversation_id: "conv-1",
							message_id: "msg-edited",
						}),
						title: "Total Revenue",
					},
					{
						answer_id: JSON.stringify({
							session_id: "sess-456",
							gen_no: 2,
							conversation_id: "conv-1",
							message_id: "msg-gone",
						}),
						title: "Revenue by Region",
					},
					{
						answer_id: JSON.stringify({
							session_id: "sess-789",
							gen_no: 3,
							conversation_id: "cx-conv-1",
						}),
						title: "SpotterX answer",
					},
				],
			});

			expect(result.isError).toBeUndefined();
			expect(fetchTML).toHaveBeenCalledWith("Revenue Dashboard", [
				// Loaded through its message: the edited version
				{
					title: "Total Revenue",
					session_identifier: "sess-edited",
					generation_number: 4,
				},
				// The load failed, so the ids in answer_id
				{
					title: "Revenue by Region",
					session_identifier: "sess-456",
					generation_number: 2,
				},
				// SpotterX: no load
				{
					title: "SpotterX answer",
					session_identifier: "sess-789",
					generation_number: 3,
				},
			]);
			expect(mockClient().loadSpotter3Answer).toHaveBeenCalledWith({
				conversationId: "conv-1",
				messageId: "msg-edited",
			});
			expect(mockClient().loadSpotter3Answer).toHaveBeenCalledWith({
				conversationId: "conv-1",
				messageId: "msg-gone",
			});
			expect(mockClient().fetchSpotterXAnswerRecipe).not.toHaveBeenCalled();
			// Both Spotter 3 answers share a conversation, which is read once
			expect(mockClient().fetchSpotter3EditedMessageIds).toHaveBeenCalledTimes(
				1,
			);
		});

		it("does not steer send_session_message to Spotter for dashboard requests", async () => {
			await server.init();
			const { listTools } = connect(server);
			const { tools } = await listTools();
			const send = tools.find((t: any) => t.name === "send_session_message");
			const create = tools.find((t: any) => t.name === "create_dashboard");

			expect(send.description).not.toContain("planning query");
			expect(send.description).toContain("use the `create_dashboard` tool");
			expect(create.description).toContain(
				"do not run the analysis yourself first",
			);
		});

		it("rejects a create with neither answers nor instructions, readably", async () => {
			await server.init();
			const { callTool } = connect(server);

			const result: any = await callTool("create_dashboard", {
				title: "Nothing to build",
			});

			expect(result.isError).toBe(true);
			expect(result.content[0].text).toContain(
				"Provide `answers` from a prior analysis, or `instructions`",
			);
		});

		it("plans first when only instructions are given", async () => {
			const fetchTML = vi.spyOn(
				ThoughtSpotService.prototype,
				"fetchTMLAndCreateLiveboard",
			);
			const { service } = stubDashboardWork();

			await server.init();
			const { callTool } = connect(server);

			const result: any = await callTool("create_dashboard", {
				title: "From a spec",
				instructions: "KPI row on top, then revenue by month as a line",
			});

			expect(result.structuredContent.status).toBe("completed");
			expect(fetchTML).not.toHaveBeenCalled();
			expect(service.createSession).toHaveBeenCalledWith(
				expect.objectContaining({ newLiveboardName: "From a spec" }),
			);
			const prompt = service.openStream.mock.calls[0][0].message;
			expect(prompt).toContain("KPI row on top");
			expect(prompt).toContain("Do not create, change or publish anything");
		});

		it("confirms its own plan through create_dashboard with the task_id", async () => {
			const { service } = stubDashboardWork({
				metadata: { liveboardId: "lb-plan" },
			});

			await server.init();
			const { callTool } = connect(server);

			const result: any = await callTool("create_dashboard", {
				task_id: "task-plan",
				instructions: "Use a line chart for the trend",
			});

			expect(result.structuredContent.status).toBe("completed");
			// Continues the planning task rather than opening a new session.
			expect(service.createSession).not.toHaveBeenCalled();
			expect(service.openStream.mock.calls[0][0].taskId).toBe("task-plan");
			const prompt = service.openStream.mock.calls[0][0].message;
			expect(prompt).toContain("confirmed it. Build the dashboard now");
			expect(prompt).toContain("Use a line chart for the trend");
		});

		it("reports an unknown task_id on create readably", async () => {
			stubDashboardWork();
			await server.init();
			const { callTool } = connect(server);

			const result: any = await callTool("create_dashboard", {
				task_id: "no-such-task",
				instructions: "Build it",
			});

			expect(result.isError).toBe(true);
			expect(result.content[0].text).toContain("That `task_id` was not found");
		});

		it("asks for a title when there is no task_id", async () => {
			await server.init();
			const { callTool } = connect(server);

			const result: any = await callTool("create_dashboard", {
				instructions: "Sales overview",
			});

			expect(result.isError).toBe(true);
			expect(result.content[0].text).toContain("Provide `title`");
		});

		it("should return error when answer_id format is invalid", async () => {
			await server.init();
			const { callTool } = connect(server);

			const result = await callTool("create_dashboard", {
				title: "Revenue Dashboard",
				answers: [{ answer_id: "not-valid-json", title: "Total Revenue" }],
			});

			expect(result.isError).toBe(true);
			expect((result.content as any[])[0].text).toContain(
				"ERROR: Invalid answer_id format",
			);
		});

		it("should return error when answer_id is missing session_id or gen_no", async () => {
			await server.init();
			const { callTool } = connect(server);

			const result = await callTool("create_dashboard", {
				title: "Revenue Dashboard",
				answers: [
					{ answer_id: JSON.stringify({ foo: "bar" }), title: "Total Revenue" },
				],
			});

			expect(result.isError).toBe(true);
			expect((result.content as any[])[0].text).toContain(
				"ERROR: Invalid answer_id format",
			);
		});

		it("reports a failed status when the answers cannot be assembled", async () => {
			vi.spyOn(
				ThoughtSpotService.prototype,
				"fetchTMLAndCreateLiveboard",
			).mockResolvedValue({
				url: undefined,
				error: new Error("Failed to import TML"),
			});
			const { service, storage } = stubDashboardWork();

			await server.init();
			const { callTool } = connect(server);

			const result: any = await callTool("create_dashboard", {
				title: "Revenue Dashboard",
				answers: ANSWERS.slice(0, 1),
			});

			expect(result.isError).toBeUndefined();
			expect(result.structuredContent.status).toBe("failed");
			expect(result.structuredContent.message).toContain(
				"Failed to import TML",
			);
			expect(service.openStream).not.toHaveBeenCalled();
			// The task lock is released even though setup failed.
			expect(storage.appendMessages).toHaveBeenCalledWith(
				result.structuredContent.task_id,
				[],
				true,
			);
		});

		it("ignores a note_tile from an older caller instead of failing", async () => {
			// note_tile is not part of the latest tool. Zod strips unknown keys rather than
			// erroring, so a client still sending it keeps working, just without a note tile.
			const spy = vi
				.spyOn(ThoughtSpotService.prototype, "fetchTMLAndCreateLiveboard")
				.mockResolvedValue({
					url: "https://test.thoughtspot.cloud/#/insights/pinboard/dash-1",
					liveboardId: "dash-1",
					error: null,
				});
			stubDashboardWork();

			await server.init();
			const { callTool } = connect(server);

			const result: any = await callTool("create_dashboard", {
				title: "Legacy Caller",
				note_tile: "<p>Ignored now</p>",
				answers: [
					{
						answer_id: JSON.stringify({ session_id: "s", gen_no: 1 }),
						title: "A",
					},
				],
			});

			expect(result.isError).toBeUndefined();
			expect(spy).toHaveBeenCalledWith("Legacy Caller", [
				{ title: "A", session_identifier: "s", generation_number: 1 },
			]);
		});

		describe("on api-version 2026-10-02 (legacy create_dashboard)", () => {
			function legacyServer() {
				return new MCPServer({
					props: { ...mockProps, apiVersion: "2026-10-02" },
					env: {} as any,
				});
			}

			it("lists the original create_dashboard and no designer tools", async () => {
				const legacy = legacyServer();
				await legacy.init();
				const { listTools } = connect(legacy);

				const tools = (await listTools()).tools ?? [];
				const names = tools.map((t) => t.name);
				expect(names).toContain("create_dashboard");
				expect(names).not.toContain("modify_dashboard");
				expect(names).not.toContain("get_dashboard_status");
				const create = tools.find((t) => t.name === "create_dashboard") as any;
				expect(Object.keys(create.inputSchema.properties)).toContain(
					"note_tile",
				);
				expect(Object.keys(create.outputSchema.properties)).toEqual(["link"]);
			});

			it("assembles the answers with the note tile and returns a link, with no design pass", async () => {
				const fetchTML = vi
					.spyOn(ThoughtSpotService.prototype, "fetchTMLAndCreateLiveboard")
					.mockResolvedValue({
						url: "https://test.thoughtspot.cloud/#/insights/pinboard/dashboard-456",
						error: null,
					});
				const { service } = stubDashboardWork();
				const legacy = legacyServer();
				await legacy.init();
				const { callTool } = connect(legacy);

				const result: any = await callTool("create_dashboard", {
					title: "Revenue Dashboard",
					note_tile: "<h2>Revenue Analysis</h2>",
					answers: ANSWERS,
				});

				expect(result.isError).toBeUndefined();
				expect(result.structuredContent).toEqual({
					link: "https://test.thoughtspot.cloud/#/insights/pinboard/dashboard-456",
				});
				expect(fetchTML).toHaveBeenCalledWith(
					"Revenue Dashboard",
					expect.any(Array),
					"<h2>Revenue Analysis</h2>",
				);
				expect(service.createSession).not.toHaveBeenCalled();
				expect(service.openStream).not.toHaveBeenCalled();
			});

			it("returns an error when liveboard creation fails", async () => {
				vi.spyOn(
					ThoughtSpotService.prototype,
					"fetchTMLAndCreateLiveboard",
				).mockResolvedValue({
					url: undefined,
					error: new Error("Failed to import TML"),
				});
				const legacy = legacyServer();
				await legacy.init();
				const { callTool } = connect(legacy);

				const result = await callTool("create_dashboard", {
					title: "Revenue Dashboard",
					note_tile: "<p>Summary</p>",
					answers: ANSWERS.slice(0, 1),
				});

				expect(result.isError).toBe(true);
				expect((result.content as any[])[0].text).toContain(
					"ERROR: Encountered an error while creating the dashboard",
				);
			});
		});
	});

	describe("testing mcp-server v2", () => {
		it("should execute session message and update flow returning responses in order", async () => {
			const expectedMessages = [
				{ type: "text" as const, text: "Thinking...", is_thinking: true },
				{
					type: "text" as const,
					text: "Total revenue is $5M.",
					is_thinking: false,
				},
			];

			const storage = new Map<string, any>();
			const mockStorage = {
				initializeConversation: vi
					.fn()
					.mockImplementation(async (id: string) => {
						storage.set(id, { messages: [], isDone: false, bookmark: 0 });
					}),
				appendMessages: vi
					.fn()
					.mockImplementation(
						async (id: string, msgs: any[], isDone = false) => {
							const state = storage.get(id);
							state.messages.push(...msgs);
							state.isDone = isDone;
						},
					),
				getNewMessages: vi.fn().mockImplementation(async (id: string) => {
					const state = storage.get(id);
					if (!state) return { messages: [], isDone: false };
					const newMsgs = state.messages.slice(state.bookmark);
					state.bookmark = state.messages.length;
					return { messages: newMsgs, isDone: state.isDone };
				}),
			};

			vi.spyOn(server as any, "getStorageService").mockReturnValue(mockStorage);
			await server.init();

			// Spy on service after init() so init() uses the default mock for getSessionInfo
			vi.spyOn(server as any, "getThoughtSpotService").mockReturnValue({
				sendSpotter3MessageStreaming: vi
					.fn()
					.mockImplementation(
						async (
							convId: string,
							_msg: string,
							_format: SpotterResponseFormat,
							appendFn: any,
						) => {
							await appendFn(convId, [expectedMessages[0]]);
							await appendFn(convId, [expectedMessages[1]], true);
						},
					),
			});

			const sendResult = await server.callSendSessionMessage(
				makeRequest("send_session_message", {
					analytical_session_id: "session-e2e-123",
					message: "What is the total revenue?",
				}),
			);
			expect(sendResult.isError).toBeUndefined();
			expect((sendResult.structuredContent as any).success).toBe(true);

			const updatesResult = await server.callGetSessionUpdates(
				makeRequest("get_session_updates", {
					analytical_session_id: "session-e2e-123",
				}),
			);
			expect(updatesResult.isError).toBeUndefined();
			const content = updatesResult.structuredContent as any;
			expect(content.is_done).toBe(true);
			expect(content.session_updates).toHaveLength(2);
			expect(content.session_updates[0]).toEqual(expectedMessages[0]);
			expect(content.session_updates[1]).toEqual(expectedMessages[1]);
		});

		it("should use the same conversation id for multiple messages in a session", async () => {
			const mockSendStreaming = vi
				.fn()
				.mockImplementation(
					async (
						convId: string,
						_msg: string,
						_format: SpotterResponseFormat,
						appendFn: any,
					) => {
						await appendFn(convId, [], true);
					},
				);

			vi.spyOn(server as any, "getStorageService").mockReturnValue({
				initializeConversation: vi.fn().mockResolvedValue(undefined),
				appendMessages: vi.fn().mockResolvedValue(undefined),
			});
			await server.init();
			vi.spyOn(server as any, "getThoughtSpotService").mockReturnValue({
				sendSpotter3MessageStreaming: mockSendStreaming,
			});

			await server.callSendSessionMessage(
				makeRequest("send_session_message", {
					analytical_session_id: "shared-session-123",
					message: "What is total revenue?",
				}),
			);
			await server.callSendSessionMessage(
				makeRequest("send_session_message", {
					analytical_session_id: "shared-session-123",
					message: "Break it down by region",
				}),
			);

			expect(mockSendStreaming).toHaveBeenCalledTimes(2);
			expect(mockSendStreaming.mock.calls[0][0]).toBe("shared-session-123");
			expect(mockSendStreaming.mock.calls[1][0]).toBe("shared-session-123");
		});

		it("should pass additional context to the agent only when provided", async () => {
			const mockSendStreaming = vi
				.fn()
				.mockImplementation(
					async (
						convId: string,
						_msg: string,
						_format: SpotterResponseFormat,
						appendFn: any,
					) => {
						await appendFn(convId, [], true);
					},
				);

			vi.spyOn(server as any, "getStorageService").mockReturnValue({
				initializeConversation: vi.fn().mockResolvedValue(undefined),
				appendMessages: vi.fn().mockResolvedValue(undefined),
			});
			await server.init();
			vi.spyOn(server as any, "getThoughtSpotService").mockReturnValue({
				sendSpotter3MessageStreaming: mockSendStreaming,
			});

			await server.callSendSessionMessage(
				makeRequest("send_session_message", {
					analytical_session_id: "session-no-ctx",
					message: "What is total revenue?",
				}),
			);
			await server.callSendSessionMessage(
				makeRequest("send_session_message", {
					analytical_session_id: "session-with-ctx",
					message: "What is total revenue?",
					additional_context: "Fiscal year starts in April",
				}),
			);

			// Without context: additional_context arg is undefined
			expect(mockSendStreaming.mock.calls[0][4]).toBeUndefined();
			// With context: additional_context is forwarded to the service
			expect(mockSendStreaming.mock.calls[1][4]).toBe(
				"Fiscal year starts in April",
			);
		});
	});
});
