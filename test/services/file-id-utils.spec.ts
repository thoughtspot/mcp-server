import { describe, expect, it } from "vitest";
import { buildFileId, parseFileId } from "../../src/services/file-id-utils";

describe("file-id-utils", () => {
	it("round-trips a file id", () => {
		const fileId = buildFileId("conv-1", "report.csv");

		expect(parseFileId(fileId)).toEqual({
			conversationId: "conv-1",
			tsFileId: "report.csv",
		});
	});

	it.each([
		["not json", "{"],
		["missing conversation", JSON.stringify({ ts_file_id: "f" })],
		["missing file", JSON.stringify({ conversation_id: "c" })],
		["empty values", JSON.stringify({ conversation_id: "", ts_file_id: "" })],
		["wrong types", JSON.stringify({ conversation_id: 1, ts_file_id: 2 })],
		["null", "null"],
	])("returns undefined for %s", (_name, fileId) => {
		expect(parseFileId(fileId)).toBeUndefined();
	});
});
