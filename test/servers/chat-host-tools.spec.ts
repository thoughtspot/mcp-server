import { connect } from "mcp-testing-kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MCPServer } from "../../src/servers/mcp-server";
import { FileTooLargeError } from "../../src/services/clients/spotter-3/spotter-3-client";
import { SpotterXAnswerAccessDeniedError } from "../../src/services/clients/spotter-x/spotter-x-client";
import { buildFileId } from "../../src/services/file-id-utils";
import { ThoughtSpotService } from "../../src/services/thoughtspot-service";
import {
	SpotterResponseFormat,
	ThoughtSpotApiError,
} from "../../src/services/types";
import { makeRequest } from "./helpers";

vi.mock("../../src/metrics/mixpanel/mixpanel", () => ({
	MixpanelTracker: class {
		track() {}
	},
}));

const baseProps = {
	instanceUrl: "https://test.thoughtspot.cloud",
	accessToken: "test-access-token",
	clientName: {
		clientId: "test-client-id",
		clientName: "test-client",
		registrationDate: 0,
	},
};

function sessionInfo(privileges: string[]) {
	return {
		clusterId: "c",
		clusterName: "c",
		releaseVersion: "10.13.0.cl-110",
		userGUID: "u",
		configInfo: {
			mixpanelConfig: { devSdkKey: "d", prodSdkKey: "p", production: false },
			selfClusterName: "c",
			selfClusterId: "c",
			enableSpotterDataSourceDiscovery: true,
		},
		userName: "user",
		currentOrgId: "org",
		privileges,
	};
}

async function newServer({
	privileges = ["DATADOWNLOADING"],
	apiVersion = "beta",
}: { privileges?: string[]; apiVersion?: string } = {}) {
	vi.spyOn(ThoughtSpotService.prototype, "getSessionInfo").mockResolvedValue(
		sessionInfo(privileges) as any,
	);
	const server = new MCPServer({
		props: { ...baseProps, apiVersion } as any,
		env: {} as any,
	});
	await server.init();
	return server;
}

const ANSWER_ID = JSON.stringify({
	session_id: "s1",
	gen_no: 2,
	conversation_id: "conv-1",
	message_id: "msg-1",
});
const DATA_SOURCE_ID = "de1b3cfd-1725-400a-b6c7-0cd0f2b70bf1";
const NEW_TOOLS = [
	"get_answer_image",
	"get_session_file",
	"get_data_source_columns",
];

describe("chat host tools", () => {
	beforeEach(() => {
		vi.spyOn(console, "error").mockImplementation(() => {});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	describe("listTools", () => {
		it("offers the new tools on beta only", async () => {
			const beta = (await connect(await newServer()).listTools()).tools ?? [];
			const latest =
				(await connect(await newServer({ apiVersion: "latest" })).listTools())
					.tools ?? [];

			expect(beta.map((t) => t.name)).toEqual(
				expect.arrayContaining(NEW_TOOLS),
			);
			for (const name of NEW_TOOLS) {
				expect(latest.map((t) => t.name)).not.toContain(name);
			}
		});

		it("hides the export tools without the data-download privilege", async () => {
			const tools =
				(await connect(await newServer({ privileges: [] })).listTools())
					.tools ?? [];
			const names = tools.map((t) => t.name);

			expect(names).not.toContain("get_answer_image");
			expect(names).not.toContain("get_session_file");
			expect(names).not.toContain("get_data");
			expect(names).toContain("get_data_source_columns");
		});
	});

	describe("get_answer_image", () => {
		it("returns the answer chart as a PNG image", async () => {
			const png = new Uint8Array([1, 2, 3]).buffer;
			const exportImage = vi
				.spyOn(ThoughtSpotService.prototype, "getSpotterAnswerImage")
				.mockResolvedValue(png);
			const { callTool } = connect(await newServer());

			const result = await callTool("get_answer_image", {
				answer_id: ANSWER_ID,
			});

			expect(result.isError).toBeFalsy();
			expect(result.content).toEqual([
				{ type: "image", data: "AQID", mimeType: "image/png" },
			]);
			expect(exportImage).toHaveBeenCalledWith({
				sessionIdentifier: "s1",
				generationNumber: 2,
			});
		});

		it("loads an expired answer again and retries", async () => {
			const exportImage = vi
				.spyOn(ThoughtSpotService.prototype, "getSpotterAnswerImage")
				.mockRejectedValueOnce(new ThoughtSpotApiError(400, "export"))
				.mockResolvedValueOnce(new ArrayBuffer(1));
			const reload = vi
				.spyOn(ThoughtSpotService.prototype, "reloadSpotterAnswer")
				.mockResolvedValue({ sessionIdentifier: "s9", generationNumber: 5 });
			const { callTool } = connect(await newServer());

			const result = await callTool("get_answer_image", {
				answer_id: ANSWER_ID,
			});

			expect(result.isError).toBeFalsy();
			expect(reload).toHaveBeenCalledWith({
				kind: "spotter3",
				conversationId: "conv-1",
				messageId: "msg-1",
			});
			expect(exportImage).toHaveBeenLastCalledWith({
				sessionIdentifier: "s9",
				generationNumber: 5,
			});
		});

		it("does not reload an answer id without reload ids", async () => {
			vi.spyOn(
				ThoughtSpotService.prototype,
				"getSpotterAnswerImage",
			).mockRejectedValue(new Error("gone"));
			const reload = vi.spyOn(
				ThoughtSpotService.prototype,
				"reloadSpotterAnswer",
			);
			const { callTool } = connect(await newServer());

			const result = await callTool("get_answer_image", {
				answer_id: JSON.stringify({ session_id: "s1", gen_no: 2 }),
			});

			expect(result.isError).toBe(true);
			expect((result.content as any)[0].text).toContain(
				"conversation may have expired",
			);
			expect(reload).not.toHaveBeenCalled();
		});

		it("explains lost access to a SpotterX answer's data model", async () => {
			vi.spyOn(
				ThoughtSpotService.prototype,
				"getSpotterAnswerImage",
			).mockRejectedValue(new Error("expired"));
			vi.spyOn(
				ThoughtSpotService.prototype,
				"reloadSpotterAnswer",
			).mockRejectedValue(new SpotterXAnswerAccessDeniedError(403, "denied"));
			const { callTool } = connect(await newServer());

			const result = await callTool("get_answer_image", {
				answer_id: ANSWER_ID,
			});

			expect(result.isError).toBe(true);
			expect((result.content as any)[0].text).toContain(
				"no longer have access",
			);
		});

		it("reports a permission error without retrying on 403", async () => {
			vi.spyOn(
				ThoughtSpotService.prototype,
				"getSpotterAnswerImage",
			).mockRejectedValue(new ThoughtSpotApiError(403, "export"));
			const reload = vi.spyOn(
				ThoughtSpotService.prototype,
				"reloadSpotterAnswer",
			);
			const { callTool } = connect(await newServer());

			const result = await callTool("get_answer_image", {
				answer_id: ANSWER_ID,
			});

			expect(result.isError).toBe(true);
			expect((result.content as any)[0].text).toContain("permission to export");
			expect(reload).not.toHaveBeenCalled();
		});

		it("asks the user to reauthenticate on 401", async () => {
			vi.spyOn(
				ThoughtSpotService.prototype,
				"getSpotterAnswerImage",
			).mockRejectedValue(new ThoughtSpotApiError(401, "export"));
			const { callTool } = connect(await newServer());

			const result = await callTool("get_answer_image", {
				answer_id: ANSWER_ID,
			});

			expect(result.isError).toBe(true);
			expect((result.content as any)[0].text).toContain("reauthenticate");
		});

		it("rejects a malformed answer id", async () => {
			const { callTool } = connect(await newServer());

			const result = await callTool("get_answer_image", { answer_id: "x" });

			expect(result.isError).toBe(true);
			expect((result.content as any)[0].text).toContain("Invalid answer_id");
		});

		it("refuses without the data-download privilege", async () => {
			const { callTool } = connect(await newServer({ privileges: [] }));

			const result = await callTool("get_answer_image", {
				answer_id: ANSWER_ID,
			});

			expect(result.isError).toBe(true);
			expect((result.content as any)[0].text).toContain("permission");
		});
	});

	describe("get_session_file", () => {
		const FILE_ID = buildFileId("conv-1", "report.csv");

		it("returns the file as an embedded resource", async () => {
			const download = vi
				.spyOn(ThoughtSpotService.prototype, "downloadSpotterFile")
				.mockResolvedValue({
					bytes: new TextEncoder().encode("a,b").buffer as ArrayBuffer,
					contentType: "text/csv",
				});
			const { callTool } = connect(await newServer());

			const result = await callTool("get_session_file", { file_id: FILE_ID });

			expect(result.isError).toBeFalsy();
			expect(result.content).toEqual([
				{
					type: "resource",
					resource: {
						uri: "thoughtspot-file:///report.csv",
						mimeType: "text/csv",
						blob: "YSxi",
					},
				},
			]);
			expect(download).toHaveBeenCalledWith(
				{ conversationId: "conv-1", tsFileId: "report.csv" },
				10 * 1024 * 1024,
			);
		});

		it("refuses files declared over the size cap", async () => {
			vi.spyOn(
				ThoughtSpotService.prototype,
				"downloadSpotterFile",
			).mockRejectedValue(new FileTooLargeError(20 * 1024 * 1024));
			const { callTool } = connect(await newServer());

			const result = await callTool("get_session_file", { file_id: FILE_ID });

			expect(result.isError).toBe(true);
			expect((result.content as any)[0].text).toContain("too large");
		});

		it("refuses files over the size cap", async () => {
			vi.spyOn(
				ThoughtSpotService.prototype,
				"downloadSpotterFile",
			).mockResolvedValue({
				bytes: new ArrayBuffer(10 * 1024 * 1024 + 1),
				contentType: "application/pdf",
			});
			const { callTool } = connect(await newServer());

			const result = await callTool("get_session_file", { file_id: FILE_ID });

			expect(result.isError).toBe(true);
			expect((result.content as any)[0].text).toContain("too large");
		});

		it.each([
			[403, "permission to download this file"],
			[404, "may have expired"],
		])("explains a %s download failure", async (status, text) => {
			vi.spyOn(
				ThoughtSpotService.prototype,
				"downloadSpotterFile",
			).mockRejectedValue(new ThoughtSpotApiError(status, "download"));
			const { callTool } = connect(await newServer());

			const result = await callTool("get_session_file", { file_id: FILE_ID });

			expect(result.isError).toBe(true);
			expect((result.content as any)[0].text).toContain(text);
		});

		it("asks the user to reauthenticate on 401", async () => {
			vi.spyOn(
				ThoughtSpotService.prototype,
				"downloadSpotterFile",
			).mockRejectedValue(new ThoughtSpotApiError(401, "download"));
			const { callTool } = connect(await newServer());

			const result = await callTool("get_session_file", { file_id: FILE_ID });

			expect((result.content as any)[0].text).toContain("reauthenticate");
		});

		it("rejects a malformed file id", async () => {
			const { callTool } = connect(await newServer());

			const result = await callTool("get_session_file", { file_id: "x" });

			expect(result.isError).toBe(true);
			expect((result.content as any)[0].text).toContain("Invalid file_id");
		});

		it("refuses without the data-download privilege", async () => {
			const download = vi.spyOn(
				ThoughtSpotService.prototype,
				"downloadSpotterFile",
			);
			const { callTool } = connect(await newServer({ privileges: [] }));

			const result = await callTool("get_session_file", { file_id: FILE_ID });

			expect(result.isError).toBe(true);
			expect(download).not.toHaveBeenCalled();
		});
	});

	describe("get_data_source_columns", () => {
		it("returns the columns as structured content", async () => {
			const columns = {
				data_source_id: DATA_SOURCE_ID,
				data_source_name: "Sales",
				columns: [
					{ name: "Revenue", category: "measure", data_type: "DOUBLE" },
				],
				truncated: false,
			};
			vi.spyOn(
				ThoughtSpotService.prototype,
				"getDataSourceColumns",
			).mockResolvedValue(columns as any);
			const { callTool } = connect(await newServer());

			const result = await callTool("get_data_source_columns", {
				data_source_id: DATA_SOURCE_ID,
			});

			expect(result.isError).toBeFalsy();
			expect(result.structuredContent).toEqual(columns);
		});

		it("rejects a data source name instead of an id", async () => {
			const lookup = vi.spyOn(
				ThoughtSpotService.prototype,
				"getDataSourceColumns",
			);
			const server = await newServer();

			await expect(
				server.callGetDataSourceColumns(
					makeRequest("get_data_source_columns", {
						data_source_id: "Sales",
					}) as any,
					undefined as any,
				),
			).rejects.toThrow(/must be a data source GUID/);
			expect(lookup).not.toHaveBeenCalled();
		});

		it("reports a missing data source", async () => {
			vi.spyOn(
				ThoughtSpotService.prototype,
				"getDataSourceColumns",
			).mockResolvedValue(undefined);
			const { callTool } = connect(await newServer());

			const result = await callTool("get_data_source_columns", {
				data_source_id: DATA_SOURCE_ID,
			});

			expect(result.isError).toBe(true);
			expect((result.content as any)[0].text).toContain("was not found");
		});

		it.each([400, 403, 404])(
			"reports an id the lookup rejects with %s as not found",
			async (status) => {
				vi.spyOn(
					ThoughtSpotService.prototype,
					"getDataSourceColumns",
				).mockRejectedValue(new ThoughtSpotApiError(status, "searchMetadata"));
				const { callTool } = connect(await newServer());

				const result = await callTool("get_data_source_columns", {
					data_source_id: DATA_SOURCE_ID,
				});

				expect(result.isError).toBe(true);
				expect((result.content as any)[0].text).toContain("was not found");
			},
		);

		it("reports upstream failures", async () => {
			vi.spyOn(
				ThoughtSpotService.prototype,
				"getDataSourceColumns",
			).mockRejectedValue(new ThoughtSpotApiError(500, "searchMetadata"));
			const { callTool } = connect(await newServer());

			const result = await callTool("get_data_source_columns", {
				data_source_id: DATA_SOURCE_ID,
			});

			expect(result.isError).toBe(true);
			expect((result.content as any)[0].text).toContain(
				"Failed to get data source columns",
			);
		});

		it("asks the user to reauthenticate on 401", async () => {
			vi.spyOn(
				ThoughtSpotService.prototype,
				"getDataSourceColumns",
			).mockRejectedValue(new ThoughtSpotApiError(401, "searchMetadata"));
			const { callTool } = connect(await newServer());

			const result = await callTool("get_data_source_columns", {
				data_source_id: DATA_SOURCE_ID,
			});

			expect((result.content as any)[0].text).toContain("reauthenticate");
		});
	});

	describe("send_session_message", () => {
		function stubStorage(server: MCPServer) {
			const storage = {
				initializeConversation: vi.fn().mockResolvedValue(undefined),
				appendMessages: vi.fn().mockResolvedValue(undefined),
			};
			vi.spyOn(server as any, "getStorageService").mockReturnValue(storage);
			return storage;
		}

		it("rejects a message over the length limit", async () => {
			const server = await newServer();
			const storage = stubStorage(server);
			const send = vi.spyOn(
				ThoughtSpotService.prototype,
				"sendSpotter3MessageStreaming",
			);
			const { callTool } = connect(server);

			const result = await callTool("send_session_message", {
				analytical_session_id: "conv-1",
				message: "x".repeat(5001),
			});

			expect(result.isError).toBe(true);
			expect((result.content as any)[0].text).toContain("too long");
			expect(storage.initializeConversation).not.toHaveBeenCalled();
			expect(send).not.toHaveBeenCalled();
		});

		it("counts characters, not UTF-16 units, toward the length limit", async () => {
			const server = await newServer();
			stubStorage(server);
			const send = vi
				.spyOn(ThoughtSpotService.prototype, "sendSpotter3MessageStreaming")
				.mockResolvedValue(undefined);
			const { callTool } = connect(server);

			const result = await callTool("send_session_message", {
				analytical_session_id: "conv-1",
				message: "😀".repeat(5000),
			});

			expect(result.isError).toBeFalsy();
			expect(send).toHaveBeenCalled();
		});

		it("counts additional_context toward the length limit", async () => {
			const server = await newServer();
			const storage = stubStorage(server);
			const send = vi.spyOn(
				ThoughtSpotService.prototype,
				"sendSpotter3MessageStreaming",
			);
			const { callTool } = connect(server);

			const result = await callTool("send_session_message", {
				analytical_session_id: "conv-1",
				message: "x".repeat(100),
				additional_context: "y".repeat(5000),
			});

			expect(result.isError).toBe(true);
			expect((result.content as any)[0].text).toContain(
				"`message` and `additional_context` together",
			);
			expect(storage.initializeConversation).not.toHaveBeenCalled();
			expect(send).not.toHaveBeenCalled();
		});

		it("rejects a message over the length limit on the SpotterX path", async () => {
			const server = await newServer();
			(server as any).sessionInfo.configInfo.isSpotterXEnabled = true;
			const storage = stubStorage(server);
			const send = vi.spyOn(
				ThoughtSpotService.prototype,
				"sendSpotterXMessageStreaming",
			);
			const { callTool } = connect(server);

			const result = await callTool("send_session_message", {
				analytical_session_id: "conv-1",
				message: "x".repeat(5001),
			});

			expect(result.isError).toBe(true);
			expect((result.content as any)[0].text).toContain("too long");
			expect(storage.initializeConversation).not.toHaveBeenCalled();
			expect(send).not.toHaveBeenCalled();
		});

		it.each([
			{ apiVersion: "beta", privileges: ["DATADOWNLOADING"], files: true },
			{ apiVersion: "beta", privileges: [], files: false },
			{ apiVersion: "latest", privileges: ["DATADOWNLOADING"], files: false },
		])(
			"surfaces files=$files for $apiVersion with privileges $privileges",
			async ({ apiVersion, privileges, files }) => {
				const server = await newServer({ apiVersion, privileges });
				stubStorage(server);
				const send = vi
					.spyOn(ThoughtSpotService.prototype, "sendSpotter3MessageStreaming")
					.mockResolvedValue(undefined);
				const { callTool } = connect(server);

				await callTool("send_session_message", {
					analytical_session_id: "conv-1",
					message: "x".repeat(5000),
				});

				expect(send).toHaveBeenCalledWith(
					"conv-1",
					"x".repeat(5000),
					SpotterResponseFormat.SIMPLIFIED,
					expect.any(Function),
					undefined,
					false,
					files,
				);
			},
		);
	});
});
