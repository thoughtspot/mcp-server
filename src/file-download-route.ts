import type { Span } from "@opentelemetry/api";
import {
	FILE_DOWNLOAD_PATH_PREFIX,
	type FileDownloadGrant,
	takeFileDownloadGrant,
} from "./servers/file-download-grant-store";
import {
	FileTooLargeError,
	conversationFileFormat,
	openConversationFile,
	readSpotterXFileBody,
} from "./services/clients/get-file/conversation-file";
import { ThoughtSpotClient } from "./services/clients/thoughtspot-client";
import { ThoughtSpotApiError } from "./services/types";
import { displayFileName, fileExtension } from "./streaming-utils";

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

// Opening a link shows this page; only its button (a POST) downloads the file. Link
// previews, mail scanners and prefetchers fetch a link with GET and never submit a form,
// so they can't use up the link or get the file. The button is disabled once clicked: a
// second submission would cancel the first and answer that the link was already used.
const DOWNLOAD_PAGE_SCRIPT = `document.querySelector("form").addEventListener("submit", (event) => {
	const button = event.target.querySelector("button");
	button.disabled = true;
	button.textContent = "Downloading…";
});`;

function downloadPage(): Response {
	const nonce = crypto.randomUUID();
	const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Download file</title>
<style>
body { font-family: system-ui, sans-serif; display: grid; place-items: center; min-height: 90vh; margin: 0; color: #1d232f; }
main { text-align: center; max-width: 28rem; padding: 1.5rem; }
button { font: inherit; padding: 0.6rem 1.4rem; border: 0; border-radius: 6px; background: #2770ef; color: #fff; cursor: pointer; }
button:disabled { opacity: 0.6; cursor: default; }
p { color: #525a69; }
</style>
</head>
<body>
<main>
<h1>Your ThoughtSpot file is ready</h1>
<form method="post"><button type="submit">Download</button></form>
<p>This link works once and expires 5 minutes after it was made.</p>
</main>
<script nonce="${nonce}">${DOWNLOAD_PAGE_SCRIPT}</script>
</body>
</html>`;
	return new Response(html, {
		headers: {
			"Content-Type": "text/html; charset=utf-8",
			"Cache-Control": "no-store",
			"Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
			"Referrer-Policy": "no-referrer",
			"X-Content-Type-Options": "nosniff",
		},
	});
}

/**
 * /files/download/<grant id>: the link `get_file` returns with `as_file`.
 *
 * GET (and HEAD) answer with a page whose Download button POSTs back to the same URL;
 * only the POST uses up the link. An app that saves the file itself POSTs directly.
 *
 * The file is streamed from ThoughtSpot as it arrives and never read into memory, so it
 * has no size cap here. The one exception is a SpotterX gateway whose storage can't
 * stream: the file then comes wrapped in a JSON envelope that has to be read and decoded,
 * so it keeps the usual cap. The grant is used up by the POST whether or not the download
 * succeeds; a host that needs the file again calls `get_file` again.
 */
export async function handleFileDownload(
	request: Request,
	namespace: DurableObjectNamespace | undefined,
): Promise<Response> {
	// Only GET (and so HEAD) and POST are routed here.
	if (request.method !== "POST") {
		return downloadPage();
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

	const { file } = grant;
	const format = conversationFileFormat(fileExtension(file.tsFileId));
	let body: ReadableStream | Uint8Array | null;
	try {
		const { response, envelope } = await openConversationFile(
			new ThoughtSpotClient(grant.client),
			file,
		);
		// The base64 envelope has to be read whole to be decoded, so it keeps the usual
		// cap; the streamed file has none.
		body = envelope
			? await readSpotterXFileBody(response, format.maxBytes)
			: response.body;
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
		"Content-Type": format.mimeType,
		"Content-Disposition": contentDisposition(displayFileName(file.tsFileId)),
		"Cache-Control": "no-store",
		"X-Content-Type-Options": "nosniff",
	});
	return new Response(body, { status: 200, headers });
}
