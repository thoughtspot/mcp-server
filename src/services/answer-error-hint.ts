import { SpotterXAnswerAccessDeniedError } from "./clients/spotter-x/spotter-x-client";

// What ThoughtSpot returns when the answer can no longer be found: 400 for its conversation, 422
// for its message in that conversation, and 404 for a SpotterX answer's agent session or recipe
const ANSWER_GONE_STATUSES = [400, 404, 422];

/** What the user can do about an Analytics Agent answer that could not be fetched */
export function answerErrorHint(
	error: unknown,
	status: number | undefined,
): string {
	if (error instanceof SpotterXAnswerAccessDeniedError) {
		return "You no longer have access to the data model behind this answer.";
	}
	if (status === 401) {
		return "Your authentication has expired, please reauthenticate and try again.";
	}
	if (status === 403) {
		return "You may not have permission to access this answer's data.";
	}
	if (status !== undefined && ANSWER_GONE_STATUSES.includes(status)) {
		return "The answer's conversation may have expired; ask the Analytics Agent the question again and pass the new answer's `answer_id`.";
	}
	return "Something went wrong, please try again later.";
}
