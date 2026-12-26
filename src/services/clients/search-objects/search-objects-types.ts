// Exported interfaces and schemas for the `search_objects` Eureka search, plus
// the object-type mappings between the `types` filter and backend vocabularies

// Internal working shape while a page is fetched, filtered and paginated.
// `last_modified` stays epoch-ms here so the `modified_since` filter can compare
// it numerically; it is converted to ISO-8601 only in the final output.
export interface SearchObjectHeader {
	id: string;
	// Present only for a visualization pinned on a Liveboard: `id` is the parent
	// Liveboard, this is the viz to pass as get_data `visualization_ids`.
	visualization_id?: string;
	name: string;
	type: SearchObjectType;
	owner: string;
	description: string | null;
	tags: string[];
	last_modified?: number;
	verified: boolean;
	external_link: string;
	// Sage/TML tokens for Answers/vizzes; null for Liveboards (spec rule).
	query: string | null;
	confidence: number;
}

// Known object types; an unrecognized backend kind passes through as its raw type.
export type SearchObjectType =
	| "LIVEBOARD"
	| "LIVEBOARD_VIZ"
	| "ANSWER"
	| "DATA_MODEL"
	| (string & {});

// Spec-shaped result item surfaced to the client (Slack contract 2026-07-09).
export interface SearchObjectResult {
	object_id: string;
	visualization_id?: string;
	title: string;
	type: SearchObjectType;
	author_name: string;
	// Omitted when the object has no description.
	description?: string;
	tags: string[];
	// ISO-8601; omitted when the backend exposes no modification time.
	last_modified?: string;
	verified: boolean;
	external_link: string;
	query: string | null;
	confidence: number;
}

export interface SearchObjectsParams {
	// A single search term matched against object names/descriptions.
	query: string;
	types?: string[];
	owner?: string;
	tag?: string;
	modifiedSince?: number;
	verifiedOnly?: boolean;
	limit?: number;
	cursor?: string;
}

// Internal accumulator returned by the search before projection.
export interface RawSearchResult {
	objects: SearchObjectHeader[];
	next_cursor: string | null;
}

// Final spec-shaped success payload (no `status` field, per the spec).
export interface SearchObjectsResult {
	results: SearchObjectResult[];
	next_cursor: string | null;
}

// Typed error codes for the error envelope (Slack contract 2026-07-09).
export type SearchErrorCode =
	| "INVALID_ARGUMENT"
	| "UNAUTHORIZED"
	| "RATE_LIMITED"
	| "UPSTREAM_TIMEOUT"
	| "INTERNAL";

// Query ran, nothing matched — not an error.
export interface SearchObjectsNoResults {
	status: "no_results";
	results: SearchObjectResult[];
	next_cursor: null;
}

// Couldn't return data.
export interface SearchObjectsError {
	status: "error";
	results: SearchObjectResult[];
	error: {
		code: SearchErrorCode;
		message: string;
		retryable: boolean;
	};
}

// The three scenarios the handler can return.
export type SearchObjectsResponse =
	| SearchObjectsResult
	| SearchObjectsNoResults
	| SearchObjectsError;

// Object-type mappings for the search: between the strict `types` filter enum
// (LIVEBOARD | LIVEBOARD_VIZ | ANSWER | DATA_MODEL) the agent supplies and the
// two backend vocabularies — the Eureka OBJECT_TYPE facet, and the resultType
// strings the backend returns which we surface as `type`.

// Strict `types` filter value -> Eureka OBJECT_TYPE facet value (the metadata
// type name, as sent by the UI's facetSelections).
const OBJECT_TYPE_FACET_VALUE: Record<string, string> = {
	LIVEBOARD: "pinboard_answer_book",
	LIVEBOARD_VIZ: "visualization",
	ANSWER: "question_answer_book",
	DATA_MODEL: "logical_table",
	// Older name for DATA_MODEL, still accepted
	WORKSHEET: "logical_table",
};

// Resolve `types` filter values to Eureka facet values, de-duplicated. Matching
// is case-insensitive; an unrecognized value passes through lowercased.
export function resolveObjectTypeFacets(types: string[]): string[] {
	return [
		...new Set(
			types.map((t) => {
				const key = t.trim().toUpperCase();
				return OBJECT_TYPE_FACET_VALUE[key] ?? t.trim().toLowerCase();
			}),
		),
	];
}

// Eureka resultType -> canonical concept surfaced as `type`. A viz pinned on a
// Liveboard ("Liveboard viz") is distinct from a standalone Answer: `id` is the
// parent Liveboard and `visualization_id` the viz (for get_data).
const RESULT_TYPE_TO_CANONICAL: Record<string, SearchObjectType> = {
	ANSWER_RESULT: "ANSWER",
	PINBOARD_RESULT: "LIVEBOARD",
	PINBOARD_VIZ_RESULT: "LIVEBOARD_VIZ",
	WORKSHEET_RESULT: "DATA_MODEL",
	LOGICAL_TABLE_RESULT: "DATA_MODEL",
};

// Map an Eureka resultType to its canonical concept, or undefined if unknown.
export function resolveResultTypeToCanonical(
	resultType: string,
): SearchObjectType | undefined {
	return RESULT_TYPE_TO_CANONICAL[resultType];
}
