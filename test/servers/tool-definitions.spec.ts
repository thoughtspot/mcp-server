import { describe, expect, it } from "vitest";
import {
	ListAnalystsInputSchema,
	MCP_CONNECTORS_UNSUPPORTED_NOTICE,
	createAnalysisSessionToolDefinition,
	createAnalysisSessionToolDefinitionSpotterXWithAnalyst,
	createAnalysisSessionToolDefinitionWithAnalyst,
	listAnalystsToolDefinition,
	listAnalystsToolDefinitionSpotterX,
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
		[
			"create_analysis_session (with analyst_id, SpotterX)",
			createAnalysisSessionToolDefinitionSpotterXWithAnalyst,
		],
		["list_analysts (SpotterX)", listAnalystsToolDefinitionSpotterX],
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

	it("derives the SpotterX variants from the base Analyst definitions, minus the connector notice", () => {
		const sessionBase = createAnalysisSessionToolDefinitionWithAnalyst;
		const sessionX = createAnalysisSessionToolDefinitionSpotterXWithAnalyst;
		expect(sessionX.name).toBe(sessionBase.name);
		expect(sessionX.description).toBe(sessionBase.description);
		expect(sessionX.annotations).toEqual(sessionBase.annotations);
		expect(sessionX.outputSchema).toEqual(sessionBase.outputSchema);
		const analystIdBase = (sessionBase.inputSchema as any).properties.analyst_id
			.description;
		const analystIdX = (sessionX.inputSchema as any).properties.analyst_id
			.description;
		expect(analystIdBase).toContain(MCP_CONNECTORS_UNSUPPORTED_NOTICE);
		expect(analystIdBase.startsWith(analystIdX)).toBe(true);
		expect(analystIdX).not.toContain(MCP_CONNECTORS_UNSUPPORTED_NOTICE);

		const listBase = listAnalystsToolDefinition;
		const listX = listAnalystsToolDefinitionSpotterX;
		expect(listBase.description).toContain(MCP_CONNECTORS_UNSUPPORTED_NOTICE);
		expect(listBase.description.startsWith(listX.description)).toBe(true);
		expect(listX.description).not.toContain(MCP_CONNECTORS_UNSUPPORTED_NOTICE);
		expect(listX.inputSchema).toEqual(listBase.inputSchema);
		expect(listX.outputSchema).toEqual(listBase.outputSchema);
		expect(listX.annotations).toEqual(listBase.annotations);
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
