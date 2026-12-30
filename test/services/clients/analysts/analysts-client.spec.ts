import { createBearerAuthenticationConfig } from "@thoughtspot/rest-api-sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	InvalidAnalystsCursorError,
	LIST_ANALYSTS_MAX_OFFSET,
	isAnalystId,
} from "../../../../src/services/clients/analysts/analysts-client";
import { ThoughtSpotClient } from "../../../../src/services/clients/thoughtspot-client";
import { ThoughtSpotApiError } from "../../../../src/services/types";

vi.mock("@thoughtspot/rest-api-sdk", () => ({
	createBearerAuthenticationConfig: vi.fn(),
	ThoughtSpotRestApi: vi.fn(),
}));

describe("analysts-client", () => {
	let client: any;
	const respond = (body: unknown, status = 200) =>
		(global.fetch as any).mockResolvedValue({
			ok: status < 400,
			status,
			json: vi.fn().mockResolvedValue(body),
			text: vi.fn().mockResolvedValue(JSON.stringify(body)),
		});

	beforeEach(() => {
		global.fetch = vi.fn();
		(createBearerAuthenticationConfig as any).mockReturnValue({
			middleware: [],
		});
		client = new ThoughtSpotClient({
			instanceUrl: "https://ts.test",
			token: "t",
			tenantId: "",
			orgId: "",
			userId: "",
		});
	});

	it.each([
		[
			{ pageSize: 2, cursor: "4", query: "q", type: "SHARED_TO_ME" },
			{ record_size: 2, record_offset: 4, query: "q", type: "SHARED_TO_ME" },
		],
		[{ pageSize: 20 }, { record_size: 20, record_offset: 0 }],
	])("searchAnalysts posts %o as %o", async (args, body) => {
		respond({ analysts: [{ id: "a-1" }] });

		await client.searchAnalysts(args);

		const [url, init] = (global.fetch as any).mock.calls[0];
		expect(url).toBe("https://ts.test/convex/spots/public/search");
		expect(init.method).toBe("POST");
		expect(JSON.parse(init.body)).toEqual(body);
	});

	it("maps analysts to id, name and description only", async () => {
		respond({
			analysts: [
				{
					id: "a-1",
					name: "Revenue",
					description: "d",
					instructions: "not exposed",
					mcp_connectors: [{ id: "c-1", name: "Jira" }],
				},
				{ id: "a-2", name: null, description: null },
			],
			total_size: 7,
		});

		expect(await client.searchAnalysts({ pageSize: 2 })).toEqual({
			analysts: [
				{ id: "a-1", name: "Revenue", description: "d" },
				{ id: "a-2", name: "", description: "" },
			],
			nextCursor: "2",
			totalSize: 7,
		});
	});

	it("defaults a missing analysts list and leaves a missing total_size undefined", async () => {
		respond({});

		expect(await client.searchAnalysts({ pageSize: 2 })).toEqual({
			analysts: [],
			totalSize: undefined,
		});
	});

	it.each([500, 403])(
		"rejects with ThoughtSpotApiError(%d) on a failed response",
		async (status) => {
			respond({ message: "boom" }, status);

			const error = await client
				.searchAnalysts({ pageSize: 20 })
				.catch((e: unknown) => e);

			expect(error).toBeInstanceOf(ThoughtSpotApiError);
			expect(error.status).toBe(status);
		},
	);

	it("sends no query for a blank query", async () => {
		respond({ analysts: [] });

		await client.searchAnalysts({ pageSize: 2, query: "" });

		const [, init] = (global.fetch as any).mock.calls[0];
		expect(JSON.parse(init.body)).toEqual({ record_size: 2, record_offset: 0 });
	});

	describe("paging", () => {
		const items = (n: number) =>
			Array.from({ length: n }, (_, i) => ({ id: `a-${i}` }));

		it.each([
			["more pages by total", { analysts: items(2), total_size: 5 }, "0", "2"],
			[
				"advances from the cursor",
				{ analysts: items(2), total_size: 9 },
				"4",
				"6",
			],
			["full page without a total", { analysts: items(2) }, "0", "2"],
		])("returns nextCursor: %s", async (_n, body, cursor, expected) => {
			respond(body);
			const result = await client.searchAnalysts({ pageSize: 2, cursor });
			expect(result.nextCursor).toBe(expected);
		});

		it.each([
			["last page by total", { analysts: items(1), total_size: 5 }, "4"],
			["empty page", { analysts: [], total_size: 5 }, "0"],
			["short page without a total", { analysts: items(1) }, "0"],
		])("omits nextCursor on %s", async (_n, body, cursor) => {
			respond(body);
			const result = await client.searchAnalysts({ pageSize: 2, cursor });
			expect(result).not.toHaveProperty("nextCursor");
		});

		it("omits totalSize value when not reported", async () => {
			respond({ analysts: items(1) });
			const result = await client.searchAnalysts({ pageSize: 2 });
			expect(result.totalSize).toBeUndefined();
		});

		it("never hands out a cursor past the max offset", async () => {
			respond({ analysts: items(2), total_size: 99999 });
			const cursor = String(LIST_ANALYSTS_MAX_OFFSET - 1);
			const result = await client.searchAnalysts({ pageSize: 2, cursor });
			expect(result).not.toHaveProperty("nextCursor");
		});

		it("accepts a cursor at the max offset", async () => {
			respond({ analysts: [] });
			await client.searchAnalysts({
				pageSize: 2,
				cursor: String(LIST_ANALYSTS_MAX_OFFSET),
			});
			const [, init] = (global.fetch as any).mock.calls[0];
			expect(JSON.parse(init.body).record_offset).toBe(
				LIST_ANALYSTS_MAX_OFFSET,
			);
		});

		it.each([
			"",
			"abc",
			"-1",
			"1.5",
			" 5",
			"1e3",
			String(LIST_ANALYSTS_MAX_OFFSET + 1),
			"99999999999999999999",
		])("throws InvalidAnalystsCursorError for cursor %j", async (cursor) => {
			const error = await client
				.searchAnalysts({ pageSize: 2, cursor })
				.catch((e: unknown) => e);
			expect(error).toBeInstanceOf(InvalidAnalystsCursorError);
			expect(global.fetch).not.toHaveBeenCalled();
		});
	});
});

describe("isAnalystId", () => {
	it.each([
		"3f0c9a52-6d1e-4b7a-9c2f-8e5d4a1b7c60",
		"3F0C9A52-6D1E-4B7A-9C2F-8E5D4A1B7C60",
		"11111111-1111-1111-1111-111111111111",
	])("accepts %s", (id) => {
		expect(isAnalystId(id)).toBe(true);
	});

	it.each([
		"Sales Analyst",
		"",
		" 3f0c9a52-6d1e-4b7a-9c2f-8e5d4a1b7c60",
		"3f0c9a52-6d1e-4b7a-9c2f-8e5d4a1b7c60x",
		"3f0c9a526d1e4b7a9c2f8e5d4a1b7c60",
	])("rejects %j", (id) => {
		expect(isAnalystId(id)).toBe(false);
	});
});
