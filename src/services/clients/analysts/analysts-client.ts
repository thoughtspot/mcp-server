import { z } from "zod";
import { fetchApi } from "../../rest-utils";
import { type ClientContext, ThoughtSpotApiError } from "../../types";
import type {
	Analyst,
	RawAnalystItem,
	RawSearchAnalystsResponse,
	SearchAnalystsParams,
	SearchAnalystsResult,
} from "./analysts-types";

// Analysts are "spots" in convex. The public search route lists the Analysts the caller can
// access (created by or shared with them), paginated by record_size / record_offset.
export const SEARCH_ANALYSTS_ENDPOINT = "/convex/spots/public/search";

// Paging limits for list_analysts. The backend accepts record_size 1..500 and record_offset
// 0..10_000 on POST /convex/spots/public/search; offsets past the cap are rejected upstream.
export const LIST_ANALYSTS_DEFAULT_PAGE_SIZE = 50;
export const LIST_ANALYSTS_MAX_PAGE_SIZE = 500;
export const LIST_ANALYSTS_MAX_OFFSET = 10_000;

// Analyst IDs are UUIDs (convex "spot" ids). Models sometimes pass an Analyst's name instead,
// which upstream reports as an opaque "Failed to load spot <value>" 400, so check the shape first.
// z.guid() accepts any 8-4-4-4-12 hex id (z.uuid() would also enforce RFC version/variant bits).
const analystIdSchema = z.guid();

export function isAnalystId(value: string): boolean {
	return analystIdSchema.safeParse(value).success;
}

/** The Analyst bound to a conversation does not exist (or is not visible to the caller). */
export class AnalystNotFoundError extends ThoughtSpotApiError {
	constructor(status: number, operation: string, body: string) {
		super(status, operation, body);
		this.name = "AnalystNotFoundError";
	}
}

/** The caller is not allowed to use the Analyst bound to a conversation. */
export class AnalystAccessDeniedError extends ThoughtSpotApiError {
	constructor(status: number, operation: string, body: string) {
		super(status, operation, body);
		this.name = "AnalystAccessDeniedError";
	}
}

/** Thrown by searchAnalysts when `cursor` is not a `nextCursor` this client handed out. */
export class InvalidAnalystsCursorError extends Error {
	constructor(cursor: string) {
		super(`Invalid analysts cursor: ${JSON.stringify(cursor)}`);
		this.name = "InvalidAnalystsCursorError";
	}
}

// Cursors are the next record offset as a decimal string, matching search_objects.
function decodeCursor(cursor: string): number {
	const offset = /^\d+$/.test(cursor) ? Number(cursor) : Number.NaN;
	if (!Number.isSafeInteger(offset) || offset > LIST_ANALYSTS_MAX_OFFSET) {
		throw new InvalidAnalystsCursorError(cursor);
	}
	return offset;
}

export function toAnalyst(raw: RawAnalystItem): Analyst {
	return {
		id: raw.id,
		name: raw.name ?? "",
		description: raw.description ?? "",
	};
}

/**
 * List the Analysts the caller can access. Pages with an opaque cursor.
 * Throws InvalidAnalystsCursorError for a bad cursor and ThoughtSpotApiError on a non-2xx response.
 */
export async function searchAnalysts(
	ctx: ClientContext,
	{ pageSize, cursor, query, type }: SearchAnalystsParams,
): Promise<SearchAnalystsResult> {
	const offset = cursor === undefined ? 0 : decodeCursor(cursor);
	const response = await fetchApi(ctx, SEARCH_ANALYSTS_ENDPOINT, {
		json: {
			record_size: pageSize,
			record_offset: offset,
			...(query ? { query } : {}),
			...(type ? { type } : {}),
		},
	});
	if (!response.ok) {
		const errorText = await response.text();
		throw new ThoughtSpotApiError(response.status, "searchAnalysts", errorText);
	}
	const data = (await response.json()) as RawSearchAnalystsResponse;
	const analysts = (data.analysts ?? []).map(toAnalyst);
	const totalSize = data.total_size;
	// With a reported total, more pages exist while the next offset is below it. Without one, a
	// full page is the only signal. Never hand out a cursor the backend would reject.
	const nextOffset = offset + analysts.length;
	const hasMore =
		analysts.length > 0 &&
		nextOffset <= LIST_ANALYSTS_MAX_OFFSET &&
		(totalSize !== undefined
			? nextOffset < totalSize
			: analysts.length === pageSize);
	return {
		analysts,
		...(hasMore && { nextCursor: String(nextOffset) }),
		totalSize,
	};
}
