// get_file: a file the Analytics Agent produced in a conversation (e.g. a CSV
// from code execution). The convex download route serves every type as
// `application/octet-stream`, so the type comes from the file name.

import type { FileRef } from "../../../streaming-utils";
import { fetchApi } from "../../rest-utils";
import { type ClientContext, ThoughtSpotApiError } from "../../types";
import type { ThoughtSpotClient } from "../thoughtspot-client";

export const GET_FILE_DEFAULT_MAX_ROWS = 100;
export const GET_FILE_MAX_ROWS_LIMIT = 1000;

const MB = 1024 * 1024;
// A CSV is parsed and row-capped, so it can be larger than content returned whole.
const CSV_MAX_BYTES = 10 * MB;
// Returned in-band as base64, which costs the client about 4/3 of this.
const BINARY_MAX_BYTES = 5 * MB;

// "file": returned whole, unparsed (PDF, Excel, and any type not listed here).
export type ConversationFileKind = "csv" | "file" | "image";

export interface ConversationFileFormat {
	kind: ConversationFileKind;
	mimeType: string;
	maxBytes: number;
}

const FILE_FORMATS: Record<string, ConversationFileFormat> = {
	csv: { kind: "csv", mimeType: "text/csv", maxBytes: CSV_MAX_BYTES },
	pdf: {
		kind: "file",
		mimeType: "application/pdf",
		maxBytes: BINARY_MAX_BYTES,
	},
	xlsx: {
		kind: "file",
		mimeType:
			"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
		maxBytes: BINARY_MAX_BYTES,
	},
	png: { kind: "image", mimeType: "image/png", maxBytes: BINARY_MAX_BYTES },
	jpg: { kind: "image", mimeType: "image/jpeg", maxBytes: BINARY_MAX_BYTES },
	jpeg: { kind: "image", mimeType: "image/jpeg", maxBytes: BINARY_MAX_BYTES },
	gif: { kind: "image", mimeType: "image/gif", maxBytes: BINARY_MAX_BYTES },
	webp: { kind: "image", mimeType: "image/webp", maxBytes: BINARY_MAX_BYTES },
};

// ThoughtSpot decides which types a tenant may download, so any other type is
// passed on whole rather than refused here.
const OTHER_FILE_FORMAT: ConversationFileFormat = {
	kind: "file",
	mimeType: "application/octet-stream",
	maxBytes: BINARY_MAX_BYTES,
};

// The format get_file returns for a file extension.
export function conversationFileFormat(
	extension: string,
): ConversationFileFormat {
	return Object.hasOwn(FILE_FORMATS, extension)
		? FILE_FORMATS[extension]
		: OTHER_FILE_FORMAT;
}

export class FileTooLargeError extends Error {
	constructor(readonly maxBytes: number) {
		super(`File is larger than ${maxBytes} bytes`);
		this.name = "FileTooLargeError";
	}
}

/*
 * Download a file of a Spotter 3 conversation. Runs as the calling user: the
 * route re-checks the download privileges and the file's expiry on every call.
 */
export async function downloadSpotter3File(
	ctx: ClientContext,
	{
		conversationId,
		tsFileId,
	}: {
		conversationId: string;
		tsFileId: string;
	},
): Promise<Response> {
	const endpoint = `/conversation/v2/${encodeURIComponent(conversationId)}/download/${encodeURIComponent(tsFileId)}`;
	const response = await fetchApi(ctx, endpoint, {
		method: "GET",
		accept: "*/*",
	});

	if (!response.ok) {
		const errorText = await response.text();
		throw new ThoughtSpotApiError(
			response.status,
			"downloadSpotter3File",
			errorText,
		);
	}

	return response;
}

/*
 * Open a conversation file's download as the user `client` runs as. A SpotterX file comes
 * from the gateway's streaming route, or from its base64 route where the engine's storage
 * can't stream (501). Only the base64 route's answer can be an envelope (`envelope`): the
 * streaming route sends the file itself, even a JSON file served as application/json.
 */
export async function openConversationFile(
	client: Pick<
		ThoughtSpotClient,
		"downloadSpotter3File" | "downloadSpotterXFile"
	>,
	file: FileRef,
): Promise<{ response: Response; envelope: boolean }> {
	if (file.source !== "spotterx") {
		const response = await client.downloadSpotter3File({
			conversationId: file.conversationId,
			tsFileId: file.tsFileId,
		});
		return { response, envelope: false };
	}
	const request = {
		conversationId: file.conversationId,
		filename: file.tsFileId,
		version: file.version,
	};
	try {
		const response = await client.downloadSpotterXFile({
			...request,
			raw: true,
		});
		return { response, envelope: false };
	} catch (error) {
		if (!(error instanceof ThoughtSpotApiError && error.status === 501)) {
			throw error;
		}
	}
	return {
		response: await client.downloadSpotterXFile(request),
		envelope: true,
	};
}

/*
 * Read a response body, giving up once it passes `maxBytes` so a large file
 * cannot exhaust the Worker's memory.
 */
export async function readBodyCapped(
	response: Response,
	maxBytes: number,
): Promise<Uint8Array> {
	const declared = Number(response.headers.get("content-length"));
	if (Number.isFinite(declared) && declared > maxBytes) {
		await response.body?.cancel();
		throw new FileTooLargeError(maxBytes);
	}

	const reader = response.body?.getReader();
	if (!reader) {
		return new Uint8Array();
	}

	const chunks: Uint8Array[] = [];
	let total = 0;
	while (true) {
		const { done, value } = await reader.read();
		if (done) {
			break;
		}
		total += value.byteLength;
		if (total > maxBytes) {
			await reader.cancel();
			throw new FileTooLargeError(maxBytes);
		}
		chunks.push(value);
	}

	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}

// Room for the envelope's other fields (file name, MIME type, version).
const ENVELOPE_OVERHEAD_BYTES = 4096;

/*
 * Read a SpotterX artifact download. The gateway answers with the raw bytes, or
 * with ADK's JSON envelope ({ filename, mime_type, version, data }, `data`
 * base64), told apart by the Content-Type. The cap applies to the file itself.
 */
export async function readSpotterXFileBody(
	response: Response,
	maxBytes: number,
): Promise<Uint8Array> {
	const isEnvelope = (response.headers.get("content-type") ?? "")
		.toLowerCase()
		.includes("application/json");
	if (!isEnvelope) {
		return readBodyCapped(response, maxBytes);
	}

	const base64 = await readEnvelopeBase64(response, maxBytes);
	// Refuse on the length alone, before any decoding.
	if (base64DecodedLength(base64) > maxBytes) {
		throw new FileTooLargeError(maxBytes);
	}
	return base64ToBytes(base64);
}

// Reads the envelope and returns only its base64 content, so the envelope's
// bytes and text can be freed before the content is decoded.
async function readEnvelopeBase64(
	response: Response,
	maxBytes: number,
): Promise<string> {
	let envelopeBytes: Uint8Array;
	try {
		// Base64 is 4/3 the size of the file, a little more with line breaks.
		envelopeBytes = await readBodyCapped(
			response,
			Math.ceil(maxBytes * 1.4) + ENVELOPE_OVERHEAD_BYTES,
		);
	} catch (error) {
		// Report the cap on the file, not on its envelope.
		throw error instanceof FileTooLargeError
			? new FileTooLargeError(maxBytes)
			: error;
	}
	const envelope = JSON.parse(new TextDecoder().decode(envelopeBytes)) as {
		data?: unknown;
		data_b64?: unknown;
	};
	const base64 = envelope.data_b64 ?? envelope.data;
	if (typeof base64 !== "string" || base64 === "") {
		throw new Error("The artifact download returned no content");
	}
	// Line breaks would put a slice boundary inside a 4-character group.
	// Python's urlsafe_b64encode uses - and _, which atob rejects.
	return base64.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
}

function base64DecodedLength(base64: string): number {
	let padding = 0;
	if (base64.endsWith("==")) {
		padding = 2;
	} else if (base64.endsWith("=")) {
		padding = 1;
	}
	return Math.floor((base64.length * 3) / 4) - padding;
}

// Decodes in slices into one preallocated array: atob on the whole string
// would hold a second copy of the file as a binary string.
function base64ToBytes(base64: string): Uint8Array {
	// A multiple of 4, so every slice is whole base64 groups.
	const SLICE = 0x10000;
	const bytes = new Uint8Array(base64DecodedLength(base64));
	let offset = 0;
	for (let i = 0; i < base64.length; i += SLICE) {
		const binary = atob(base64.slice(i, i + SLICE));
		for (let j = 0; j < binary.length; j++) {
			bytes[offset++] = binary.charCodeAt(j);
		}
	}
	return bytes;
}

// Base64 in slices: String.fromCharCode(...bytes) overflows the stack on a large file.
export function bytesToBase64(bytes: Uint8Array): string {
	const SLICE = 0x8000;
	let binary = "";
	for (let i = 0; i < bytes.length; i += SLICE) {
		binary += String.fromCharCode(...bytes.subarray(i, i + SLICE));
	}
	return btoa(binary);
}
