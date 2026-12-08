// Analyst IDs are UUIDs (convex "spot" ids). Models sometimes pass an Analyst's name instead,
// which upstream reports as an opaque "Failed to load spot <value>" 400, so check the shape first.
const ANALYST_ID_PATTERN =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isAnalystId(value: string): boolean {
	return ANALYST_ID_PATTERN.test(value);
}
