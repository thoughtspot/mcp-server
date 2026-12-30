import {
	UPSTREAM_OPERATION_NAMES,
	type UpstreamOperation,
} from "../metrics/runtime/tool-metrics";
import { getActiveSpan } from "../metrics/tracing/tracing-utils";
import type { AnswerRegenerationIds } from "./answer-id-utils";
import type { SpotterXAnswerArtifact } from "./clients/spotter-x/spotter-x-client";
import type { ThoughtSpotClient } from "./clients/thoughtspot-client";
import type { AnswerSessionIds } from "./types";

type SpotterXAnswerIds = Extract<AnswerRegenerationIds, { kind: "spotterx" }>;

/**
 * The recipe of an answer's latest version, given the ids it was first made with. Its artifact
 * is named after those ids for good. Saving an edit raises the artifact's version above 1 and
 * points `assets` at the recipe of the edited answer. An answer without an artifact is from before
 * SpotterX kept them, and was never edited.
 */
export function latestSpotterXAnswerRecipe(
	artifacts: Record<string, SpotterXAnswerArtifact>,
	{ sessionId, genNo }: { sessionId: string; genNo: number },
): { recipeName: string; isEdited: boolean } {
	const artifact = artifacts[`answer-${sessionId}-${genNo}`];
	if (!artifact || (artifact.version ?? 1) <= 1) {
		return { recipeName: `recipe-${sessionId}-${genNo}-json`, isEdited: false };
	}
	const recipeName = artifact.assets?.find((name) =>
		name.startsWith("recipe-"),
	);
	if (!recipeName) {
		// Falling back to the original would hide the edit
		throw new Error("The edited SpotterX answer has no recipe");
	}
	return { recipeName, isEdited: true };
}

/**
 * Regenerates SpotterX answers at their latest version. Reads each agent session once, so use
 * a new instance for each batch of answers: a longer-lived one would miss later edits.
 */
export class SpotterXAnswerRegenerator {
	private readonly artifactReads = new Map<
		string,
		Promise<Record<string, SpotterXAnswerArtifact>>
	>();

	constructor(
		private readonly client: ThoughtSpotClient,
		private readonly observeUpstreamCall: <T>(
			operation: UpstreamOperation,
			call: () => Promise<T>,
		) => Promise<T>,
	) {}

	/**
	 * Rebuild an answer from the recipe of its latest version, in a new session. Rejects when
	 * the agent session can't be read, as the original may be outdated.
	 */
	async regenerate(ids: SpotterXAnswerIds): Promise<AnswerSessionIds> {
		const { conversationId } = ids;
		const span = getActiveSpan();
		span?.setAttributes({
			session_identifier: ids.sessionId,
			generation_number: ids.genNo,
		});
		const { recipeName, isEdited } = latestSpotterXAnswerRecipe(
			await this.readArtifacts(conversationId),
			ids,
		);
		span?.setAttributes({
			recipe_name: recipeName,
			is_answer_edited: isEdited,
		});

		const recipe = await this.observeUpstreamCall(
			UPSTREAM_OPERATION_NAMES.fetchAgentArtifact,
			() =>
				this.client.fetchSpotterXAnswerRecipe({ conversationId, recipeName }),
		);
		return this.observeUpstreamCall(
			UPSTREAM_OPERATION_NAMES.remintAgentAnswer,
			() => this.client.remintSpotterXAnswer({ recipe }),
		);
	}

	private readArtifacts(
		conversationId: string,
	): Promise<Record<string, SpotterXAnswerArtifact>> {
		let read = this.artifactReads.get(conversationId);
		if (!read) {
			read = this.observeUpstreamCall(
				UPSTREAM_OPERATION_NAMES.fetchAgentSession,
				() => this.client.fetchSpotterXAnswerArtifacts({ conversationId }),
			);
			this.artifactReads.set(conversationId, read);
		}
		return read;
	}
}
