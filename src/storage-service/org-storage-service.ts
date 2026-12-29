import {
	type EnsureFreshResult,
	type GlobalTokenData,
	isExpired,
} from "../servers/user-token-store-server";

// Client for the per-user org/token Durable Object (UserTokenStoreSQLite,
// bound as USER_TOKEN_OBJECT). Owns the active-org selection and the keep-warm
// global cluster token. Kept separate from the Spotter conversation storage
// (StorageServiceClient) so the two surface areas stay isolated.
export class OrgStorageServiceClient {
	// Single per-user DO instance name; all org/token state lives under it.
	private static readonly STORAGE_STUB_ID = "__active_org__";

	constructor(
		private readonly namespace: DurableObjectNamespace,
		private readonly accessTokenHashUrlSafe: string,
	) {}

	private headers(): HeadersInit {
		return {
			"Content-Type": "application/json",
			Accept: "application/json",
		};
	}

	private stubFor(id: string): DurableObjectStub {
		const doId = this.namespace.idFromName(
			`${this.accessTokenHashUrlSafe}:${id}`,
		);
		return this.namespace.get(doId);
	}

	private url(id: string, operation: string): string {
		return `https://internal/storage/${encodeURIComponent(id)}/${operation}`;
	}

	async getActiveOrgIdAndToken(): Promise<{
		activeOrgId: string | null;
		activeOrgToken: string | null;
	}> {
		const id = OrgStorageServiceClient.STORAGE_STUB_ID;
		const response = await this.stubFor(id).fetch(
			this.url(id, "active-org-id-and-token"),
			{
				method: "GET",
				headers: this.headers(),
			},
		);
		if (!response.ok) {
			const body = await response.text();
			throw new Error(`Failed to get active org (${response.status}): ${body}`);
		}
		const data = (await response.json()) as {
			activeOrgId: string | null;
			activeOrgToken: string | null;
		};
		return {
			activeOrgId: data.activeOrgId ?? null,
			activeOrgToken: data.activeOrgToken ?? null,
		};
	}

	async setActiveOrgIdAndToken(
		activeOrgId: string,
		orgToken?: string,
	): Promise<void> {
		const id = OrgStorageServiceClient.STORAGE_STUB_ID;
		const response = await this.stubFor(id).fetch(
			this.url(id, "active-org-id-and-token"),
			{
				method: "POST",
				headers: this.headers(),
				body: JSON.stringify({ activeOrgId, activeOrgToken: orgToken ?? null }),
			},
		);
		if (!response.ok) {
			const body = await response.text();
			throw new Error(`Failed to set active org (${response.status}): ${body}`);
		}
	}

	// Returns the global token to use. In one step, the DO stores the grant's token if
	// it has nothing valid, and refreshes a token about to expire (one refresh at a
	// time across the user's sessions).
	async ensureFreshGlobalToken(
		grant?: GlobalTokenData,
	): Promise<EnsureFreshResult> {
		const id = OrgStorageServiceClient.STORAGE_STUB_ID;
		const response = await this.stubFor(id).fetch(
			this.url(id, "ensure-fresh"),
			{
				method: "POST",
				headers: this.headers(),
				body: JSON.stringify({ grant }),
			},
		);
		if (response.status === 404) {
			return this.getTokenFromPreviousRelease(grant);
		}
		if (!response.ok) {
			const body = await response.text();
			throw new Error(
				`Failed to ensure a fresh global token (${response.status}): ${body}`,
			);
		}
		return (await response.json()) as EnsureFreshResult;
	}

	// For some seconds during a deploy, the DO can still run the previous release,
	// which has no ensure-fresh route. Do the same with its routes, except for the
	// refresh. Remove this with those routes in the next release.
	private async getTokenFromPreviousRelease(
		grant?: GlobalTokenData,
	): Promise<EnsureFreshResult> {
		const id = OrgStorageServiceClient.STORAGE_STUB_ID;
		const request = async (method: "GET" | "POST", body?: GlobalTokenData) => {
			const response = await this.stubFor(id).fetch(
				this.url(id, "global-token-data"),
				{ method, headers: this.headers(), body: body && JSON.stringify(body) },
			);
			if (!response.ok) {
				throw new Error(
					`Failed to ${method} global token data (${response.status}): ${await response.text()}`,
				);
			}
			return response.json();
		};
		const stored = (await request("GET")) as Omit<EnsureFreshResult, "outcome">;
		if (stored.globalToken && !isExpired(stored)) {
			return { ...stored, outcome: "fresh" };
		}
		if (!grant || isExpired(grant)) {
			return { ...stored, outcome: "absent" };
		}
		await request("POST", grant);
		return {
			globalToken: grant.globalToken,
			globalTokenExpiresAt: grant.globalTokenExpiresAt ?? null,
			outcome: "fresh",
		};
	}

	async setLastSeen(): Promise<void> {
		const id = OrgStorageServiceClient.STORAGE_STUB_ID;
		const response = await this.stubFor(id).fetch(this.url(id, "last-seen"), {
			method: "POST",
			headers: this.headers(),
		});
		if (!response.ok) {
			const body = await response.text();
			throw new Error(
				`Failed to touch last-seen (${response.status}): ${body}`,
			);
		}
	}
}
