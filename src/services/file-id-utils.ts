/** Ids needed to download an agent-generated file */
export interface ParsedFileId {
	conversationId: string;
	tsFileId: string;
}

// The download needs the conversation from the file event, which may differ from the session id
export function buildFileId(conversationId: string, tsFileId: string): string {
	return JSON.stringify({
		conversation_id: conversationId,
		ts_file_id: tsFileId,
	});
}

/** Parse a `file_id`. Undefined when it is malformed. */
export function parseFileId(fileId: string): ParsedFileId | undefined {
	try {
		const { conversation_id, ts_file_id } = JSON.parse(fileId);
		if (
			typeof conversation_id === "string" &&
			conversation_id !== "" &&
			typeof ts_file_id === "string" &&
			ts_file_id !== ""
		) {
			return { conversationId: conversation_id, tsFileId: ts_file_id };
		}
	} catch {
		// Fall through
	}
	return undefined;
}
