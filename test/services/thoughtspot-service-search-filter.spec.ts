import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	ThoughtSpotService,
	buildAgentMessage,
} from "../../src/services/thoughtspot-service";

const worksheet = (id: string) => ({
	object_id: id,
	title: id,
	type: "DATA_MODEL",
	author_name: "a",
	tags: [],
	verified: false,
	external_link: "",
	query: null,
	confidence: 1,
});
const liveboard = (id: string) => ({ ...worksheet(id), type: "LIVEBOARD" });

describe("ThoughtSpotService.searchObjects AI-disabled filter", () => {
	let client: any;
	let service: ThoughtSpotService;

	beforeEach(() => {
		vi.restoreAllMocks();
		vi.spyOn(console, "error").mockImplementation(() => {});
		client = {
			instanceUrl: "https://test.thoughtspot.com",
			searchMetadata: vi.fn(),
			searchObjects: vi.fn(),
		};
		service = new ThoughtSpotService(client);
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
