/** Ownership filter for listing Analysts (convex `SpotType`). */
export type AnalystListType = "ALL" | "CREATED_BY_ME" | "SHARED_TO_ME";

/** An Analyst as returned by the MCP server: only what the host agent needs. */
export interface Analyst {
	id: string;
	name: string;
	description: string;
}

export interface SearchAnalystsParams {
	pageSize: number;
	/** Opaque `nextCursor` from a previous result; omit for the first page. */
	cursor?: string;
	query?: string;
	type?: AnalystListType;
}

export interface SearchAnalystsResult {
	analysts: Analyst[];
	/** Present only when more pages exist. Pass it back unchanged as `cursor`. */
	nextCursor?: string;
	/** Undefined when the backend did not report a total. */
	totalSize?: number;
}

/** Raw `AnalystItem` from convex `POST /convex/spots/public/search` (subset we read). */
export interface RawAnalystItem {
	id: string;
	name?: string | null;
	description?: string | null;
}

export interface RawSearchAnalystsResponse {
	analysts?: RawAnalystItem[];
	total_size?: number;
}
