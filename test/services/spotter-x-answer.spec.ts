import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	SpotterXAnswerRegenerator,
	latestSpotterXAnswerRecipe,
} from "../../src/services/spotter-x-answer";
import { ThoughtSpotApiError } from "../../src/services/types";

const ORIGINAL = { sessionId: "session-9", genNo: 3 };
const EDIT = {
	version: 2,
	assets: ["snapshot-1", "recipe-from-assets"],
};

describe("latestSpotterXAnswerRecipe", () => {
	it.each([
		["has no artifact", {}],
		["is at version 1", { "answer-session-9-3": { version: 1 } }],
		["has no version", { "answer-session-9-3": {} }],
		["is unedited while another answer is edited", { "answer-other-1": EDIT }],
	])("is the original's when the answer %s", (_, artifacts) => {
		expect(latestSpotterXAnswerRecipe(artifacts, ORIGINAL)).toEqual({
			recipeName: "recipe-session-9-3-json",
			isEdited: false,
		});
	});

	it("is the one an edit's assets name", () => {
		expect(
			latestSpotterXAnswerRecipe({ "answer-session-9-3": EDIT }, ORIGINAL),
		).toEqual({ recipeName: "recipe-from-assets", isEdited: true });
	});

	it.each([
		["no assets", undefined],
		["no recipe among its assets", ["snapshot-1"]],
	])("throws when an edit has %s", (_, assets) => {
		expect(() =>
			latestSpotterXAnswerRecipe(
				{ "answer-session-9-3": { version: 2, assets } },
				ORIGINAL,
			),
		).toThrow("has no recipe");
	});
});

describe("SpotterXAnswerRegenerator", () => {
	const ids = {
		kind: "spotterx" as const,
		conversationId: "cx-conv-1",
		...ORIGINAL,
	};
	const REBUILT = {
		sessionIdentifier: "session-reminted",
		generationNumber: 7,
	};
	let client: Record<string, ReturnType<typeof vi.fn>>;
	let regenerator: SpotterXAnswerRegenerator;

	beforeEach(() => {
		client = {
			fetchSpotterXAnswerArtifacts: vi.fn().mockResolvedValue({}),
			fetchSpotterXAnswerRecipe: vi.fn().mockResolvedValue({ recipe: 1 }),
			remintSpotterXAnswer: vi.fn().mockResolvedValue(REBUILT),
		};
		regenerator = new SpotterXAnswerRegenerator(client as any, (_, call) =>
			call(),
		);
	});

	it("rebuilds the answer from the recipe of its latest version", async () => {
		client.fetchSpotterXAnswerArtifacts.mockResolvedValue({
			"answer-session-9-3": EDIT,
		});

		expect(await regenerator.regenerate(ids)).toEqual(REBUILT);
		expect(client.fetchSpotterXAnswerRecipe).toHaveBeenCalledWith({
			conversationId: "cx-conv-1",
			recipeName: "recipe-from-assets",
		});
		expect(client.remintSpotterXAnswer).toHaveBeenCalledWith({
			recipe: { recipe: 1 },
		});
	});

	it("fails rather than use the original when the agent session can't be read", async () => {
		const error = new ThoughtSpotApiError(500, "fetchSpotterXAnswerArtifacts");
		client.fetchSpotterXAnswerArtifacts.mockRejectedValue(error);

		await expect(regenerator.regenerate(ids)).rejects.toBe(error);
		expect(client.fetchSpotterXAnswerRecipe).not.toHaveBeenCalled();
	});
});
