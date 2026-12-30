import { describe, expect, it } from "vitest";
import {
	resolveObjectTypeFacets,
	resolveResultTypeToCanonical,
} from "../../../../src/services/clients/search-objects/search-objects-types";

describe("search-objects-types", () => {
	describe("resolveObjectTypeFacets", () => {
		it("maps the strict type enum to Eureka facet values", () => {
			expect(resolveObjectTypeFacets(["LIVEBOARD"])).toEqual([
				"pinboard_answer_book",
			]);
			expect(resolveObjectTypeFacets(["LIVEBOARD_VIZ"])).toEqual([
				"visualization",
			]);
			expect(resolveObjectTypeFacets(["ANSWER"])).toEqual([
				"question_answer_book",
			]);
			expect(resolveObjectTypeFacets(["WORKSHEET"])).toEqual(["logical_table"]);
			expect(resolveObjectTypeFacets(["DATA_MODEL"])).toEqual([
				"logical_table",
			]);
		});

		it("is case- and whitespace-insensitive", () => {
			expect(resolveObjectTypeFacets(["  liveboard  "])).toEqual([
				"pinboard_answer_book",
			]);
			expect(resolveObjectTypeFacets(["Answer"])).toEqual([
				"question_answer_book",
			]);
		});

		it("de-duplicates resolved facets", () => {
			expect(
				resolveObjectTypeFacets(["LIVEBOARD", "WORKSHEET", "WORKSHEET"]),
			).toEqual(["pinboard_answer_book", "logical_table"]);
		});

		it("passes an unrecognized value through lowercased", () => {
			expect(resolveObjectTypeFacets(["connection"])).toEqual(["connection"]);
		});
	});

	describe("resolveResultTypeToCanonical", () => {
		it("maps backend resultType strings to output types", () => {
			expect(resolveResultTypeToCanonical("ANSWER_RESULT")).toBe("ANSWER");
			expect(resolveResultTypeToCanonical("PINBOARD_RESULT")).toBe("LIVEBOARD");
			expect(resolveResultTypeToCanonical("PINBOARD_VIZ_RESULT")).toBe(
				"LIVEBOARD_VIZ",
			);
			expect(resolveResultTypeToCanonical("WORKSHEET_RESULT")).toBe(
				"DATA_MODEL",
			);
			// A logical table surfaces as a data model too.
			expect(resolveResultTypeToCanonical("LOGICAL_TABLE_RESULT")).toBe(
				"DATA_MODEL",
			);
		});

		it("returns undefined for an unknown resultType", () => {
			expect(resolveResultTypeToCanonical("CONNECTION_RESULT")).toBeUndefined();
		});
	});
});
