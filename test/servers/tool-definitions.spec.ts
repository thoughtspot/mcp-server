import { describe, expect, it } from "vitest";
import {
	CreateAnalysisSessionWithAnalystInputSchema,
	ListAnalystsInputSchema,
	MCP_CONNECTORS_UNSUPPORTED_NOTICE,
	createAnalysisSessionToolDefinition,
	createAnalysisSessionToolDefinitionWithAnalyst,
	listAnalystsToolDefinition,
} from "../../src/servers/tool-definitions";
import {
	LIST_ANALYSTS_DEFAULT_PAGE_SIZE,
	LIST_ANALYSTS_MAX_PAGE_SIZE,
} from "../../src/services/clients/analysts/analysts-client";

// Tool schemas are served to embed customers, so they must stay whitelabeled.
// Scoped to the Analyst tools; older tools predate this rule.
const BRANDED = /spotter|thoughtspot/i;

describe("Analyst tool definitions", () => {
	it.each([
		[
			"create_analysis_session (with analyst_id)",
			createAnalysisSessionToolDefinitionWithAnalyst,
		],
		["list_analysts", listAnalystsToolDefinition],
	])("%s has no branded terms", (_name, def) => {
		const text = JSON.stringify([
			def.description,
			def.inputSchema,
			def.outputSchema,
		]);
		expect(text).not.toMatch(BRANDED);
	});

	// The `analysts_not_supported` error text is asserted unbranded in mcp-server.spec.ts, in the
	// tests that trigger it.

	it("derives the Analyst definition from the base definition", () => {
		const base = createAnalysisSessionToolDefinition;
		const derived = createAnalysisSessionToolDefinitionWithAnalyst;
		expect(derived.description.startsWith(base.description)).toBe(true);
		expect(derived.description).toContain("analyst_id");
		expect(derived.annotations).toEqual(base.annotations);
		expect(JSON.stringify(derived.outputSchema)).not.toContain(
			"connector_notice",
		);
	});

	it("carries the connector notice on analyst_id only, not on list_analysts", () => {
		const analystIdDescription =
			CreateAnalysisSessionWithAnalystInputSchema.shape.analyst_id.description;
		expect(analystIdDescription).toContain(MCP_CONNECTORS_UNSUPPORTED_NOTICE);
		expect(listAnalystsToolDefinition.description).not.toContain(
			MCP_CONNECTORS_UNSUPPORTED_NOTICE,
		);
	});

	it("ListAnalystsInputSchema applies the default page size and bounds it", () => {
		expect(ListAnalystsInputSchema.parse({}).page_size).toBe(
			LIST_ANALYSTS_DEFAULT_PAGE_SIZE,
		);
		expect(ListAnalystsInputSchema.safeParse({ page_size: 0 }).success).toBe(
			false,
		);
		expect(
			ListAnalystsInputSchema.safeParse({
				page_size: LIST_ANALYSTS_MAX_PAGE_SIZE + 1,
			}).success,
		).toBe(false);
	});
});
