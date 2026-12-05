import type { ClientContext } from "../services/types";
import type { FileRef } from "../streaming-utils";

/**
 * Short-lived, single-use grants behind `get_file` download links.
 *
 * `get_file` with `as_file` returns a link instead of the file, so a large file is
 * streamed from ThoughtSpot to the host app and never held in the Worker's memory. The
 * link holds only a random grant id. The grant, kept here, holds what the download needs:
 * the caller's ThoughtSpot credentials and the one file it may fetch.
 *
 * Each grant gets its own Durable Object instance, named by its id, so the request that
 * follows the link reaches the same storage that wrote it, wherever it lands. A Durable
 * Object can also read and delete a grant in one step, which is what makes a link work
 * once. KV would be simpler, but it is only eventually consistent across locations, and
 * a link is usually opened within seconds of being made.
 */

export const FILE_DOWNLOAD_GRANT_TTL_MS = 5 * 60 * 1000;
export const FILE_DOWNLOAD_PATH_PREFIX = "/files/download/";

const GRANT_KEY = "grant";
const GRANT_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export interface FileDownloadGrant {
	client: ClientContext;
	file: FileRef;
	fileName: string;
	mimeType: string;
	// The cap on a SpotterX file that arrives wrapped in a JSON envelope, which has to be
	// read whole to be decoded. A file that arrives as a stream has no cap.
	envelopeMaxBytes: number;
	expiresAt: number;
}

export class FileDownloadGrantStoreSQLite {
	constructor(private state: DurableObjectState) {}

	async fetch(request: Request): Promise<Response> {
		const operation = new URL(request.url).pathname.split("/").pop();

		if (request.method === "PUT" && operation === "grant") {
			const grant = (await request.json()) as FileDownloadGrant;
			await this.state.storage.put(GRANT_KEY, grant);
			// Remove the grant even if the link is never opened.
			await this.state.storage.setAlarm(grant.expiresAt);
			return Response.json({ ok: true });
		}

		if (request.method === "POST" && operation === "take") {
			const grant = await this.state.storage.get<FileDownloadGrant>(GRANT_KEY);
			if (grant) {
				await this.state.storage.deleteAll();
			}
			if (!grant || grant.expiresAt <= Date.now()) {
				return new Response("Not Found", { status: 404 });
			}
			return Response.json(grant);
		}

		return new Response("Not Found", { status: 404 });
	}

	async alarm(): Promise<void> {
		await this.state.storage.deleteAll();
	}
}

// The Durable Object is named by a hash of the grant id, not the id itself: tracing
// records the name of every Durable Object a request reaches, and the id is a credential
// until the link is used.
async function stubFor(namespace: DurableObjectNamespace, grantId: string) {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(grantId),
	);
	const name = [...new Uint8Array(digest)]
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
	return namespace.get(namespace.idFromName(name));
}

/** Store a grant and return the id that goes in its link. */
export async function createFileDownloadGrant(
	namespace: DurableObjectNamespace,
	grant: Omit<FileDownloadGrant, "expiresAt">,
	now = Date.now(),
): Promise<{ grantId: string; expiresAt: number }> {
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	const grantId = btoa(String.fromCharCode(...bytes))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
	const expiresAt = now + FILE_DOWNLOAD_GRANT_TTL_MS;
	const response = await (await stubFor(namespace, grantId)).fetch(
		"https://internal/file-download/grant",
		{
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ ...grant, expiresAt }),
		},
	);
	if (!response.ok) {
		throw new Error(
			`Failed to store a file download grant (${response.status})`,
		);
	}
	return { grantId, expiresAt };
}

/**
 * Take a grant: it is returned once, then gone. Null when the id is malformed, unknown,
 * already used or expired. Throws when the grant store fails, so the caller can tell
 * that apart from a dead link.
 */
export async function takeFileDownloadGrant(
	namespace: DurableObjectNamespace,
	grantId: string,
): Promise<FileDownloadGrant | null> {
	if (!GRANT_ID_PATTERN.test(grantId)) {
		return null;
	}
	const response = await (await stubFor(namespace, grantId)).fetch(
		"https://internal/file-download/take",
		{ method: "POST" },
	);
	if (response.status === 404) {
		return null;
	}
	if (!response.ok) {
		throw new Error(
			`Failed to take a file download grant (${response.status})`,
		);
	}
	return (await response.json()) as FileDownloadGrant;
}
