import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	ThoughtSpotService,
	buildAgentMessage,
} from "../../src/services/thoughtspot-service";

const worksheet = (id: string) => ({
	object_id: id,
	title: id,
	type: "WORKSHEET",
	author_name: "a",
	tags: [],
	verified: false,
	external_link: "",
	query: null,
	confidence: 1,
});
const liveboard = (id: string) => ({ ...worksheet(id), type: "LIVEBOARD" });

describe("ThoughtSpotService (chat host tools)", () => {
	let client: any;
	let service: ThoughtSpotService;

	beforeEach(() => {
		vi.restoreAllMocks();
		vi.spyOn(console, "error").mockImplementation(() => {});
		client = {
			instanceUrl: "https://test.thoughtspot.com",
			exportAnswerReport: vi.fn(),
			downloadSpotter3File: vi.fn(),
			searchMetadata: vi.fn(),
			searchObjects: vi.fn(),
		};
		service = new ThoughtSpotService(client);
	});

	describe("getSpotterAnswerImage", () => {
		it("exports the answer as a PNG", async () => {
			const png = new Uint8Array([137, 80, 78, 71]).buffer;
			client.exportAnswerReport.mockResolvedValue({
				arrayBuffer: vi.fn().mockResolvedValue(png),
			});

			const result = await service.getSpotterAnswerImage({
				sessionIdentifier: "s1",
				generationNumber: 3,
			});

			expect(result).toBe(png);
			expect(client.exportAnswerReport).toHaveBeenCalledWith({
				session_identifier: "s1",
				generation_number: 3,
				file_format: "PNG",
			});
		});

		it("propagates export errors", async () => {
			client.exportAnswerReport.mockRejectedValue(new Error("boom"));

			await expect(
				service.getSpotterAnswerImage({
					sessionIdentifier: "s1",
					generationNumber: 3,
				}),
			).rejects.toThrow("boom");
		});
	});

	describe("downloadSpotterFile", () => {
		it("downloads through the client", async () => {
			const file = { bytes: new ArrayBuffer(2), contentType: "text/csv" };
			client.downloadSpotter3File.mockResolvedValue(file);

			const result = await service.downloadSpotterFile({
				conversationId: "c1",
				tsFileId: "f.csv",
			});

			expect(result).toBe(file);
			expect(client.downloadSpotter3File).toHaveBeenCalledWith({
				conversationId: "c1",
				tsFileId: "f.csv",
				maxBytes: undefined,
			});
		});

		it("passes the size cap to the client", async () => {
			client.downloadSpotter3File.mockResolvedValue({
				bytes: new ArrayBuffer(1),
				contentType: "text/csv",
			});

			await service.downloadSpotterFile(
				{ conversationId: "c1", tsFileId: "f.csv" },
				99,
			);

			expect(client.downloadSpotter3File).toHaveBeenCalledWith({
				conversationId: "c1",
				tsFileId: "f.csv",
				maxBytes: 99,
			});
		});
	});

	describe("getDataSourceColumns", () => {
		it("groups columns from metadata_detail.columns", async () => {
			client.searchMetadata.mockResolvedValue([
				{
					metadata_id: "ws-1",
					metadata_name: "Sales",
					metadata_detail: {
						columns: [
							{
								header: { name: "Order Date" },
								type: "ATTRIBUTE",
								dataType: "DATE",
							},
							{
								header: { name: "Shipped At" },
								type: "ATTRIBUTE",
								dataType: "DATE_TIME",
							},
							{
								header: { name: "Region", description: "Sales region" },
								type: "ATTRIBUTE",
								dataType: "VARCHAR",
							},
							{
								header: { name: "Revenue" },
								type: "MEASURE",
								dataType: "DOUBLE",
							},
							{ header: {}, type: "MEASURE" },
							{ header: { name: "Untyped" } },
						],
					},
				},
			]);

			const result = await service.getDataSourceColumns("ws-1");

			expect(client.searchMetadata).toHaveBeenCalledWith({
				metadata: [{ identifier: "ws-1", type: "LOGICAL_TABLE" }],
				include_details: true,
				record_size: 1,
			});
			expect(result).toEqual({
				data_source_id: "ws-1",
				data_source_name: "Sales",
				columns: [
					{ name: "Order Date", category: "date", data_type: "DATE" },
					{ name: "Shipped At", category: "date", data_type: "DATE_TIME" },
					{
						name: "Region",
						description: "Sales region",
						category: "attribute",
						data_type: "VARCHAR",
					},
					{ name: "Revenue", category: "measure", data_type: "DOUBLE" },
					{ name: "Untyped", category: "attribute", data_type: "" },
				],
				truncated: false,
			});
		});

		it("reads columns from storables and falls back to header fields", async () => {
			client.searchMetadata.mockResolvedValue([
				{
					metadata_header: { name: "From Header" },
					metadata_detail: {
						storables: [
							{
								columns: [
									{
										header: { name: "Qty" },
										type: "MEASURE",
										dataType: "INT64",
									},
								],
							},
						],
					},
				},
			]);

			const result = await service.getDataSourceColumns("ws-2");

			expect(result).toMatchObject({
				data_source_id: "ws-2",
				data_source_name: "From Header",
				columns: [{ name: "Qty", category: "measure" }],
			});
		});

		it("uses the id as the name and returns no columns without details", async () => {
			client.searchMetadata.mockResolvedValue([{}]);

			const result = await service.getDataSourceColumns("ws-3");

			expect(result).toEqual({
				data_source_id: "ws-3",
				data_source_name: "ws-3",
				columns: [],
				truncated: false,
			});
		});

		it("caps the number of columns", async () => {
			const columns = Array.from({ length: 501 }, (_, i) => ({
				header: { name: `c${i}` },
				type: "ATTRIBUTE",
				dataType: "VARCHAR",
			}));
			client.searchMetadata.mockResolvedValue([
				{ metadata_id: "ws-4", metadata_detail: { columns } },
			]);

			const result = await service.getDataSourceColumns("ws-4");

			expect(result?.columns).toHaveLength(500);
			expect(result?.truncated).toBe(true);
		});

		it("does not flag truncation for nameless entries", async () => {
			const columns = Array.from({ length: 500 }, (_, i) => ({
				header: { name: `c${i}` },
				type: "ATTRIBUTE",
				dataType: "VARCHAR",
			}));
			client.searchMetadata.mockResolvedValue([
				{
					metadata_id: "ws-5",
					metadata_detail: { columns: [...columns, { header: {} }] },
				},
			]);

			const result = await service.getDataSourceColumns("ws-5");

			expect(result?.columns).toHaveLength(500);
			expect(result?.truncated).toBe(false);
		});

		it("returns undefined when the data source is not found", async () => {
			client.searchMetadata.mockResolvedValue([]);

			expect(await service.getDataSourceColumns("missing")).toBeUndefined();
		});
	});

	describe("searchObjects AI-disabled data source filter", () => {
		it("drops data sources with AI answers turned off", async () => {
			client.searchObjects.mockResolvedValue({
				results: [worksheet("ws-on"), worksheet("ws-off"), liveboard("lb-1")],
				next_cursor: "next",
			});
			client.searchMetadata.mockResolvedValue([
				{
					metadata_id: "ws-on",
					metadata_header: { aiAnswerGenerationDisabled: false },
				},
				{
					metadata_header: { id: "ws-off", aiAnswerGenerationDisabled: true },
				},
			]);

			const result = await service.searchObjects({ query: "sales" });

			expect(client.searchMetadata).toHaveBeenCalledWith({
				metadata: [
					{ identifier: "ws-on", type: "LOGICAL_TABLE" },
					{ identifier: "ws-off", type: "LOGICAL_TABLE" },
				],
				record_size: 2,
			});
			expect(result).toEqual({
				results: [worksheet("ws-on"), liveboard("lb-1")],
				next_cursor: "next",
			});
		});

		it("returns no_results when every result was dropped and there are no more pages", async () => {
			client.searchObjects.mockResolvedValue({
				results: [worksheet("ws-off")],
				next_cursor: null,
			});
			client.searchMetadata.mockResolvedValue([
				{
					metadata_id: "ws-off",
					metadata_header: { aiAnswerGenerationDisabled: true },
				},
			]);

			const result = await service.searchObjects({ query: "sales" });

			expect(result).toEqual({
				status: "no_results",
				results: [],
				next_cursor: null,
			});
		});

		it("keeps the page cursor when every result on the page was dropped", async () => {
			client.searchObjects.mockResolvedValue({
				results: [worksheet("ws-off")],
				next_cursor: "next",
			});
			client.searchMetadata.mockResolvedValue([
				{
					metadata_id: "ws-off",
					metadata_header: { aiAnswerGenerationDisabled: true },
				},
			]);

			const result = await service.searchObjects({ query: "sales" });

			expect(result).toEqual({ results: [], next_cursor: "next" });
		});

		it("keeps results unchanged when none are disabled", async () => {
			const page = { results: [worksheet("ws-on")], next_cursor: null };
			client.searchObjects.mockResolvedValue(page);
			client.searchMetadata.mockResolvedValue([
				{
					metadata_id: "ws-on",
					metadata_header: { aiAnswerGenerationDisabled: false },
				},
			]);

			expect(await service.searchObjects({ query: "sales" })).toBe(page);
		});

		it("fails open when the lookup fails", async () => {
			const page = { results: [worksheet("ws-1")], next_cursor: null };
			client.searchObjects.mockResolvedValue(page);
			client.searchMetadata.mockRejectedValue(new Error("down"));

			expect(await service.searchObjects({ query: "sales" })).toBe(page);
		});

		it("skips the lookup without data sources", async () => {
			const page = { results: [liveboard("lb-1")], next_cursor: null };
			client.searchObjects.mockResolvedValue(page);

			expect(await service.searchObjects({ query: "sales" })).toBe(page);
			expect(client.searchMetadata).not.toHaveBeenCalled();
		});

		it("passes no_results and error envelopes through", async () => {
			const envelope = { status: "no_results", results: [], next_cursor: null };
			client.searchObjects.mockResolvedValue(envelope);

			expect(await service.searchObjects({ query: "sales" })).toBe(envelope);
			expect(client.searchMetadata).not.toHaveBeenCalled();
		});
	});
});

describe("buildAgentMessage", () => {
	it("appends additional context when given", () => {
		expect(buildAgentMessage("q", "ctx")).toBe("q\n\nAdditional Context:\nctx");
	});

	it("strips hidden control characters but keeps line breaks and tabs", () => {
		expect(
			buildAgentMessage("a\u0000b\u001b\tc\nd\u007f", "x\u0007\r\ny"),
		).toBe("ab\tc\nd\n\nAdditional Context:\nx\r\ny");
	});

	it("drops context that is only control characters", () => {
		expect(buildAgentMessage("q", "\u0000\u0001")).toBe("q");
	});

	it("returns the message alone without context", () => {
		expect(buildAgentMessage("q")).toBe("q");
		expect(buildAgentMessage("q", "")).toBe("q");
	});
});
