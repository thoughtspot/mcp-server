/**
 * The `answer_id` handed to the host agent for each Analytics Agent answer: a JSON string,
 * written here when a conversation stream yields an answer and read back by the tools that
 * take one (get_data, create_dashboard).
 *
 * Those tools always regenerate the answer rather than read the session it was handed out
 * with. That session expires after about 8 hours, and still shows the original after a user
 * edits the answer. Regenerating takes `conversation_id` plus `message_id` for Spotter 3, or
 * plus the original `session_id` + `gen_no` for SpotterX, whose agent session names the answer
 * after them.
 * SpotterX answers have no message id, so an id without a `message_id` is a SpotterX one.
 */

/** What it takes to regenerate an answer */
export type AnswerRegenerationIds =
	// Loaded through its conversation message, as last edited
	| { kind: "spotter3"; conversationId: string; messageId: string }
	// Rebuilt from the recipe of its latest version, stored under its conversation
	| {
			kind: "spotterx";
			conversationId: string;
			sessionId: string;
			genNo: number;
	  };

/** An answer to put on a dashboard, before it is regenerated */
export interface ParsedAnswer {
	title: string;
	ids: AnswerRegenerationIds;
}

export function buildAnswerId(
	conversationId: string,
	item: { id?: string; metadata?: { session_id?: string; gen_no?: number } },
): string {
	return JSON.stringify({
		session_id: item.metadata?.session_id,
		gen_no: item.metadata?.gen_no,
		conversation_id: conversationId,
		message_id: item.id,
	});
}

/**
 * Parse an `answer_id`. Undefined (and logged) when it is malformed, or was issued before
 * conversation ids were added and so cannot be regenerated.
 */
export function parseAnswerId(
	answerId: string,
): AnswerRegenerationIds | undefined {
	try {
		const {
			session_id: sessionId,
			gen_no: genNo,
			conversation_id: conversationId,
			message_id: messageId,
		} = JSON.parse(answerId);
		if (typeof conversationId === "string") {
			if (typeof messageId === "string") {
				return { kind: "spotter3", conversationId, messageId };
			}
			if (typeof sessionId === "string" && typeof genNo === "number") {
				return { kind: "spotterx", conversationId, sessionId, genNo };
			}
		}
	} catch {
		// Logged below with the other malformed ids
	}
	console.error("Could not parse answer_id:", answerId);
	return undefined;
}
