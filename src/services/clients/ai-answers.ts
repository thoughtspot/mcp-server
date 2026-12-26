// A missing flag means AI answers are on, as the Spotter backend treats it.
export function isAiDisabled(
	header: { aiAnswerGenerationDisabled?: boolean } | undefined,
): boolean {
	return header?.aiAnswerGenerationDisabled === true;
}
