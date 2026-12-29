import { describe, expect, it, vi } from "vitest";
import { OrgStorageServiceClient } from "../../src/storage-service/org-storage-service";

const HOUR_MS = 60 * 60 * 1000;

type Stored = { globalToken: string; globalTokenExpiresAt?: number };

// A store that still runs the previous release: no ensure-fresh route, and separate
// routes to read and write the global token.
function previousReleaseStore(initial?: Stored) {
	let stored = initial;
	const fetch = vi.fn(async (url: string, init?: RequestInit) => {
		const route = `${init?.method} ${new URL(url).pathname.split("/").pop()}`;
		if (route === "GET global-token-data") {
			return Response.json({
				globalToken: stored?.globalToken ?? null,
				globalTokenExpiresAt: stored?.globalTokenExpiresAt ?? null,
			});
		}
		if (route === "POST global-token-data") {
			stored = JSON.parse(String(init?.body));
			return Response.json({ ok: true });
		}
		return new Response("Not Found", { status: 404 });
	});
	return {
		client: clientFor(fetch),
		get stored() {
			return stored;
		},
	};
}

function clientFor(fetch: unknown) {
	return new OrgStorageServiceClient(
		{
			idFromName: (name: string) => name,
			get: () => ({ fetch }),
		} as unknown as DurableObjectNamespace,
		"hash",
	);
}

const grant = (expiresInMs: number) => ({
	globalToken: "grant-token",
	globalRefreshToken: "refresh-token",
	instanceUrl: "https://ts.example.com",
	globalTokenExpiresAt: Date.now() + expiresInMs,
});

describe("OrgStorageServiceClient.ensureFreshGlobalToken during a deploy", () => {
	it("uses the token stored by the previous release and doesn't replace it", async () => {
		const current = {
			globalToken: "refreshed-token",
			globalTokenExpiresAt: Date.now() + HOUR_MS,
		};
		const store = previousReleaseStore(current);

		const res = await store.client.ensureFreshGlobalToken(grant(HOUR_MS));

		expect(res).toMatchObject(current);
		expect(store.stored).toEqual(current);
	});

	it.each([
		["nothing is stored", undefined],
		[
			"the stored token expired",
			{ globalToken: "old", globalTokenExpiresAt: 1 },
		],
	])("stores and uses the sign-in token when %s", async (_, initial) => {
		const store = previousReleaseStore(initial);
		const signIn = grant(HOUR_MS);

		const res = await store.client.ensureFreshGlobalToken(signIn);

		expect(res).toMatchObject({
			globalToken: "grant-token",
			globalTokenExpiresAt: signIn.globalTokenExpiresAt,
		});
		expect(store.stored).toEqual(signIn);
	});

	it("never stores an expired sign-in token", async () => {
		const store = previousReleaseStore();

		const res = await store.client.ensureFreshGlobalToken(grant(-1));

		expect(res.globalToken).toBeNull();
		expect(store.stored).toBeUndefined();
	});

	it("still fails on any other error", async () => {
		const fetch = vi.fn(async () => new Response("boom", { status: 500 }));

		await expect(
			clientFor(fetch).ensureFreshGlobalToken(grant(HOUR_MS)),
		).rejects.toThrow("500");
		expect(fetch).toHaveBeenCalledTimes(1);
	});
});
