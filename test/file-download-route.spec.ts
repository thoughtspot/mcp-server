import { afterEach, describe, expect, it, vi } from "vitest";
import {
	handleFileDownload,
	redactFileDownloadUrl,
} from "../src/file-download-route";
import {
	FILE_DOWNLOAD_GRANT_TTL_MS,
	createFileDownloadGrant,
	takeFileDownloadGrant,
} from "../src/servers/file-download-grant-store";
import * as conversationFile from "../src/services/clients/get-file/conversation-file";
import * as spotterXClient from "../src/services/clients/spotter-x/spotter-x-client";
import { ThoughtSpotApiError } from "../src/services/types";
import { fakeFileDownloadNamespace } from "./helpers/fake-file-download-namespace";

const grantFor = (overrides: Record<string, unknown> = {}) => ({
	client: {
		instanceUrl: "https://ts.example.com",
		token: "user-token",
		tenantId: "",
		orgId: "",
		userId: "",
	},
	file: {
		source: "spotter3",
		conversationId: "conv-1",
		tsFileId: "sales_20261205_034133_nGS5.csv",
	},
	...overrides,
});

const linkUrl = (grantId: string) =>
	`https://mcp.example.com/files/download/${grantId}`;
// The download itself: the POST the page's Download button sends.
const linkRequest = (grantId: string) =>
	new Request(linkUrl(grantId), { method: "POST" });

describe("file download grants", () => {
	it("gives a grant out once", async () => {
		const { namespace } = fakeFileDownloadNamespace();
		const { grantId } = await createFileDownloadGrant(namespace, grantFor());

		expect(grantId).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(await takeFileDownloadGrant(namespace, grantId)).toMatchObject(
			grantFor(),
		);
		expect(await takeFileDownloadGrant(namespace, grantId)).toBeNull();
	});

	it("does not give out an expired grant, and removes it", async () => {
		const { namespace, alarms } = fakeFileDownloadNamespace();
		const now = Date.now();
		const { grantId, expiresAt } = await createFileDownloadGrant(
			namespace,
			grantFor(),
			now - FILE_DOWNLOAD_GRANT_TTL_MS - 1,
		);

		expect([...alarms.values()]).toEqual([expiresAt]);
		expect(await takeFileDownloadGrant(namespace, grantId)).toBeNull();
	});

	it("removes a grant when its alarm runs", async () => {
		const { namespace, runAlarms } = fakeFileDownloadNamespace();
		const { grantId, expiresAt } = await createFileDownloadGrant(
			namespace,
			grantFor(),
		);

		await runAlarms(expiresAt - 1);
		expect(await takeFileDownloadGrant(namespace, grantId)).not.toBeNull();

		const second = await createFileDownloadGrant(namespace, grantFor());
		await runAlarms(second.expiresAt);
		expect(await takeFileDownloadGrant(namespace, second.grantId)).toBeNull();
	});

	it("keeps the grant id out of the Durable Object's name", async () => {
		const { namespace, instances } = fakeFileDownloadNamespace();
		const { grantId } = await createFileDownloadGrant(namespace, grantFor());

		const [name] = [...instances.keys()];
		expect(instances.size).toBe(1);
		expect(name).toMatch(/^[0-9a-f]{64}$/);
		expect(name).not.toContain(grantId);
		// The same grant id reaches the same storage.
		expect(await takeFileDownloadGrant(namespace, grantId)).not.toBeNull();
		expect(instances.size).toBe(1);
	});

	it("ignores ids that could not have come from a link", async () => {
		const { namespace, instances } = fakeFileDownloadNamespace();

		expect(await takeFileDownloadGrant(namespace, "../../etc")).toBeNull();
		expect(instances.size).toBe(0);
	});
});

describe("handleFileDownload", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("streams the file from ThoughtSpot without reading it first", async () => {
		const { namespace } = fakeFileDownloadNamespace();
		const { grantId } = await createFileDownloadGrant(
			namespace,
			grantFor({
				file: {
					source: "spotter3",
					conversationId: "conv-1",
					tsFileId: 'q"3é_20261205_034133_nGS5.csv',
				},
			}),
		);
		const encoder = new TextEncoder();
		let pulls = 0;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				pulls++;
				if (pulls === 1) {
					controller.enqueue(encoder.encode("region,sales\n"));
				} else if (pulls === 2) {
					controller.enqueue(encoder.encode("West,1\n"));
				} else {
					controller.close();
				}
			},
		});
		const download = vi
			.spyOn(conversationFile, "downloadSpotter3File")
			.mockResolvedValue(new Response(body));

		const response = await handleFileDownload(linkRequest(grantId), namespace);

		expect(download).toHaveBeenCalledWith(grantFor().client, {
			conversationId: "conv-1",
			tsFileId: 'q"3é_20261205_034133_nGS5.csv',
		});
		expect(response.status).toBe(200);
		// Only the stream's first chunk is buffered before the response is handed back.
		expect(pulls).toBeLessThanOrEqual(1);
		expect(response.headers.get("content-type")).toBe("text/csv");
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(response.headers.get("content-disposition")).toBe(
			"attachment; filename=\"q_3_.csv\"; filename*=UTF-8''q_3%C3%A9.csv",
		);
		expect(await response.text()).toBe("region,sales\nWest,1\n");
	});

	it.each(["GET", "HEAD"])(
		"shows a Download page on %s without using up the link",
		async (method) => {
			const { namespace } = fakeFileDownloadNamespace();
			const { grantId } = await createFileDownloadGrant(namespace, grantFor());
			const download = vi
				.spyOn(conversationFile, "downloadSpotter3File")
				.mockResolvedValue(new Response("a"));

			const page = await handleFileDownload(
				new Request(linkUrl(grantId), { method }),
				namespace,
			);
			const post = await handleFileDownload(linkRequest(grantId), namespace);

			expect(page.status).toBe(200);
			expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
			expect(page.headers.get("cache-control")).toBe("no-store");
			expect(page.headers.get("content-disposition")).toBeNull();
			expect(post.status).toBe(200);
			expect(download).toHaveBeenCalledTimes(1);
		},
	);

	it("serves a page whose button posts back and whose script runs only by nonce", async () => {
		const page = await handleFileDownload(
			new Request(linkUrl("A".repeat(43))),
			undefined,
		);
		const html = await page.text();
		const csp = page.headers.get("content-security-policy") ?? "";
		const nonce = csp.match(/'nonce-([^']+)'/)?.[1];

		expect(html).toContain('<form method="post">');
		expect(nonce).toBeTruthy();
		expect(html).toContain(`<script nonce="${nonce}">`);
		expect(csp).toContain("default-src 'none'");
		expect(csp).toContain("form-action 'self'");
		expect(csp).toContain("frame-ancestors 'none'");
		expect(page.headers.get("referrer-policy")).toBe("no-referrer");
	});

	describe("SpotterX files", () => {
		const spotterXGrant = () =>
			grantFor({
				file: {
					source: "spotterx",
					conversationId: "session-1",
					tsFileId: "q3.csv",
					version: 2,
				},
			});

		// The raw route is not available on this gateway, so the base64 route is used.
		const notStreamable = () =>
			new ThoughtSpotApiError(501, "downloadSpotterXFile", "");

		it("streams the file from the gateway's raw route", async () => {
			const { namespace } = fakeFileDownloadNamespace();
			const { grantId } = await createFileDownloadGrant(
				namespace,
				spotterXGrant(),
			);
			const download = vi
				.spyOn(spotterXClient, "downloadSpotterXFile")
				.mockResolvedValue(new Response("a,b\n1,2\n"));

			const response = await handleFileDownload(
				linkRequest(grantId),
				namespace,
			);

			expect(download).toHaveBeenCalledWith(grantFor().client, {
				conversationId: "session-1",
				filename: "q3.csv",
				version: 2,
				raw: true,
			});
			expect(download).toHaveBeenCalledOnce();
			expect(await response.text()).toBe("a,b\n1,2\n");
		});

		it("streams a JSON file from the raw route unchanged", async () => {
			const { namespace } = fakeFileDownloadNamespace();
			const { grantId } = await createFileDownloadGrant(
				namespace,
				spotterXGrant(),
			);
			const file = '[{"region":"East","Total sales":1}]';
			vi.spyOn(spotterXClient, "downloadSpotterXFile").mockResolvedValue(
				new Response(file, {
					headers: { "content-type": "application/json" },
				}),
			);

			const response = await handleFileDownload(
				linkRequest(grantId),
				namespace,
			);

			expect(response.status).toBe(200);
			expect(await response.text()).toBe(file);
		});

		it("falls back to the JSON envelope when the raw route can't stream", async () => {
			const { namespace } = fakeFileDownloadNamespace();
			const { grantId } = await createFileDownloadGrant(
				namespace,
				spotterXGrant(),
			);
			const download = vi
				.spyOn(spotterXClient, "downloadSpotterXFile")
				.mockRejectedValueOnce(notStreamable())
				.mockResolvedValueOnce(
					new Response(JSON.stringify({ data: btoa("a,b\n") }), {
						headers: { "content-type": "application/json" },
					}),
				);

			const response = await handleFileDownload(
				linkRequest(grantId),
				namespace,
			);

			expect(download).toHaveBeenLastCalledWith(grantFor().client, {
				conversationId: "session-1",
				filename: "q3.csv",
				version: 2,
			});
			expect(await response.text()).toBe("a,b\n");
		});

		it("does not fall back when the raw route refuses the file", async () => {
			const { namespace } = fakeFileDownloadNamespace();
			const { grantId } = await createFileDownloadGrant(
				namespace,
				spotterXGrant(),
			);
			const download = vi
				.spyOn(spotterXClient, "downloadSpotterXFile")
				.mockRejectedValueOnce(
					new ThoughtSpotApiError(404, "downloadSpotterXFile", ""),
				);

			const response = await handleFileDownload(
				linkRequest(grantId),
				namespace,
			);

			expect(response.status).toBe(404);
			expect(download).toHaveBeenCalledOnce();
		});

		it("refuses an enveloped file over the cap", async () => {
			const { namespace } = fakeFileDownloadNamespace();
			const { grantId } = await createFileDownloadGrant(
				namespace,
				spotterXGrant(),
			);
			vi.spyOn(spotterXClient, "downloadSpotterXFile")
				.mockRejectedValueOnce(notStreamable())
				.mockResolvedValueOnce(
					new Response(JSON.stringify({ data: btoa("x") }), {
						headers: {
							"content-type": "application/json",
							// Past the CSV cap, even as base64.
							"content-length": String(20 * 1024 * 1024),
						},
					}),
				);

			const response = await handleFileDownload(
				linkRequest(grantId),
				namespace,
			);

			expect(response.status).toBe(413);
		});
	});

	it("refuses a link the second time", async () => {
		const { namespace } = fakeFileDownloadNamespace();
		const { grantId } = await createFileDownloadGrant(namespace, grantFor());
		vi.spyOn(conversationFile, "downloadSpotter3File").mockResolvedValue(
			new Response("a"),
		);

		await handleFileDownload(linkRequest(grantId), namespace);
		const second = await handleFileDownload(linkRequest(grantId), namespace);

		expect(second.status).toBe(410);
		expect(second.headers.get("content-type")).toBe(
			"text/plain; charset=utf-8",
		);
		expect(await second.text()).toMatch(/Call get_file again/);
	});

	it("answers 502 when the grant can't be read", async () => {
		const namespace = {
			idFromName: (name: string) => name,
			get: () => ({
				fetch: async () => {
					throw new Error("Durable Object unavailable");
				},
			}),
		} as unknown as DurableObjectNamespace;
		vi.spyOn(console, "error").mockImplementation(() => {});

		const response = await handleFileDownload(
			linkRequest("A".repeat(43)),
			namespace,
		);

		expect(response.status).toBe(502);
		expect(await response.text()).toMatch(/Call get_file again/);
	});

	it("answers 502, not 410, when the grant store returns an error", async () => {
		const namespace = {
			idFromName: (name: string) => name,
			get: () => ({
				fetch: async () => new Response("", { status: 500 }),
			}),
		} as unknown as DurableObjectNamespace;
		vi.spyOn(console, "error").mockImplementation(() => {});

		const response = await handleFileDownload(
			linkRequest("A".repeat(43)),
			namespace,
		);

		expect(response.status).toBe(502);
	});

	it("refuses an unknown link without calling ThoughtSpot", async () => {
		const { namespace } = fakeFileDownloadNamespace();
		const download = vi.spyOn(conversationFile, "downloadSpotter3File");

		const response = await handleFileDownload(
			linkRequest("A".repeat(43)),
			namespace,
		);

		expect(response.status).toBe(410);
		expect(download).not.toHaveBeenCalled();
	});

	it.each([
		[400, "FILE_EXPIRED", 410, /has expired/],
		[401, "", 401, /session expired/],
		[403, "", 403, /could not be downloaded/],
		[404, "", 404, /could not be downloaded/],
		[500, "", 502, /could not be fetched/],
	])(
		"maps an upstream %i to %i",
		async (upstreamStatus, body, status, message) => {
			const { namespace } = fakeFileDownloadNamespace();
			const { grantId } = await createFileDownloadGrant(namespace, grantFor());
			vi.spyOn(console, "error").mockImplementation(() => {});
			vi.spyOn(conversationFile, "downloadSpotter3File").mockRejectedValue(
				new ThoughtSpotApiError(upstreamStatus, "downloadSpotter3File", body),
			);

			const response = await handleFileDownload(
				linkRequest(grantId),
				namespace,
			);

			expect(response.status).toBe(status);
			expect(await response.text()).toMatch(message);
		},
	);
});

describe("redactFileDownloadUrl", () => {
	it("overwrites every attribute that holds a download link's path", () => {
		const setAttributes = vi.fn();
		const grantId = "A".repeat(43);

		redactFileDownloadUrl(
			{ setAttributes },
			new URL(`https://mcp.example.com/files/download/${grantId}`),
		);

		expect(setAttributes).toHaveBeenCalledWith({
			request_url: "https://mcp.example.com/files/download/<redacted>",
			"url.full": "https://mcp.example.com/files/download/<redacted>",
			"url.path": "/files/download/<redacted>",
		});
		expect(JSON.stringify(setAttributes.mock.calls)).not.toContain(grantId);
	});

	it("leaves other requests alone", () => {
		const setAttributes = vi.fn();

		redactFileDownloadUrl(
			{ setAttributes },
			new URL("https://mcp.example.com/mcp"),
		);

		expect(setAttributes).not.toHaveBeenCalled();
	});
});
