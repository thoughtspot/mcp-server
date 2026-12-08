import type { Span } from "@opentelemetry/api";
import {
	FILE_DOWNLOAD_PATH_PREFIX,
	type FileDownloadGrant,
	takeFileDownloadGrant,
} from "./servers/file-download-grant-store";
import {
	FileTooLargeError,
	downloadSpotter3File,
	readSpotterXFileBody,
} from "./services/clients/get-file/conversation-file";
import { downloadSpotterXFile } from "./services/clients/spotter-x/spotter-x-client";
import { ThoughtSpotApiError } from "./services/types";

// Characters that cannot go in a quoted Content-Disposition file name: quotes, slashes
// and control characters.
function isUnsafeFileNameChar(char: string): boolean {
	return (
		char === '"' || char === "\\" || char === "/" || char.charCodeAt(0) < 0x20
	);
}

function contentDisposition(fileName: string): string {
	const safe =
		[...fileName]
			.map((char) => (isUnsafeFileNameChar(char) ? "_" : char))
			.join("")
			.trim() || "file";
	const ascii = safe.replace(/[^\x20-\x7e]/g, "_");
	return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(safe)}`;
}

/**
 * A download link's path is a credential until it is used. When the request is for one,
 * overwrite every span attribute that copied its URL (the tracing library's request span
 * records the full URL and the path, and ours records `request_url`), so the grant id
 * never leaves in a trace.
 */
export function redactFileDownloadUrl(
	span: Pick<Span, "setAttributes">,
	url: URL,
): void {
	if (!url.pathname.startsWith(FILE_DOWNLOAD_PATH_PREFIX)) {
		return;
	}
	const path = `${FILE_DOWNLOAD_PATH_PREFIX}<redacted>`;
	span.setAttributes({
		request_url: `${url.origin}${path}`,
		"url.full": `${url.origin}${path}`,
		"url.path": path,
	});
}

function textResponse(status: number, message: string): Response {
	return new Response(message, {
		status,
		headers: {
			"Content-Type": "text/plain; charset=utf-8",
			"Cache-Control": "no-store",
		},
	});
}

/**
 * GET /files/download/<grant id>: the link `get_file` returns with `as_file`.
 *
 * The file is streamed from ThoughtSpot as it arrives and never read into memory, so it
 * has no size cap here. The one exception is a SpotterX gateway whose storage can't
 * stream: the file then comes wrapped in a JSON envelope that has to be read and decoded,
 * so it keeps the usual cap. The grant is used
 * up by this request whether or not the download succeeds; a host that needs the file
 * again calls `get_file` again.
 */
export async function handleFileDownload(
	request: Request,
	namespace: DurableObjectNamespace | undefined,
): Promise<Response> {
	// Only a GET uses up the link: a HEAD (a link preview, a client checking the link)
	// must not leave the user's download to fail.
	if (request.method !== "GET") {
		return new Response(null, {
			status: 405,
			headers: { Allow: "GET", "Cache-Control": "no-store" },
		});
	}
	const grantId = new URL(request.url).pathname.slice(
		FILE_DOWNLOAD_PATH_PREFIX.length,
	);
	let grant: FileDownloadGrant | null;
	try {
		grant = namespace ? await takeFileDownloadGrant(namespace, grantId) : null;
	} catch (error) {
		console.error("Could not read a file download grant:", error);
		return textResponse(
			502,
			"The download link could not be checked. Call get_file again for a new one.",
		);
	}
	if (!grant) {
		return textResponse(
			410,
			"This download link has expired or was already used. Call get_file again for a new one.",
		);
	}

	let body: ReadableStream | Uint8Array | null;
	try {
		const { file } = grant;
		if (file.source === "spotterx") {
			const request = {
				conversationId: file.conversationId,
				filename: file.tsFileId,
				version: file.version,
			};
			let raw: Response | undefined;
			try {
				raw = await downloadSpotterXFile(grant.client, {
					...request,
					raw: true,
				});
			} catch (error) {
				// 501: this engine's storage can't stream; take the base64 route instead.
				if (!(error instanceof ThoughtSpotApiError && error.status === 501)) {
					throw error;
				}
			}
			// The raw route always sends the file itself, even a JSON file served as
			// application/json, so only the base64 route's answer can be an envelope.
			body = raw
				? raw.body
				: await readSpotterXFileBody(
						await downloadSpotterXFile(grant.client, request),
						grant.envelopeMaxBytes,
					);
		} else {
			body = (
				await downloadSpotter3File(grant.client, {
					conversationId: file.conversationId,
					tsFileId: file.tsFileId,
				})
			).body;
		}
	} catch (error) {
		if (error instanceof FileTooLargeError) {
			return textResponse(
				413,
				"The file is too large to download here. The user can download it in ThoughtSpot.",
			);
		}
		if (error instanceof ThoughtSpotApiError) {
			if (
				error.status === 400 &&
				/FILE_EXPIRED|expired/i.test(error.body ?? "")
			) {
				return textResponse(
					410,
					"This file has expired. Ask the Analytics Agent to produce it again.",
				);
			}
			if (error.status === 401) {
				return textResponse(
					401,
					"The ThoughtSpot session expired. Call get_file again for a new link.",
				);
			}
			if (error.status === 403 || error.status === 404) {
				return textResponse(error.status, "The file could not be downloaded.");
			}
		}
		console.error("File download failed:", error);
		return textResponse(502, "The file could not be fetched from ThoughtSpot.");
	}

	const headers = new Headers({
		"Content-Type": grant.mimeType,
		"Content-Disposition": contentDisposition(grant.fileName),
		"Cache-Control": "no-store",
		"X-Content-Type-Options": "nosniff",
	});
	return new Response(body, { status: 200, headers });
}
