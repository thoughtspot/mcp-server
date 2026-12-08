import { SpanStatusCode } from "@opentelemetry/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const tracingState = vi.hoisted(() => ({
	span: undefined as
		| {
				setAttribute: ReturnType<typeof vi.fn>;
				setAttributes: ReturnType<typeof vi.fn>;
				setStatus: ReturnType<typeof vi.fn>;
		  }
		| undefined,
}));

vi.mock("../src/metrics/tracing/tracing-utils", () => ({
	withSpan: async (_name: string, fn: (span: any) => Promise<unknown>) => {
		const span = {
			setAttribute: vi.fn(),
			setAttributes: vi.fn(),
			setStatus: vi.fn(),
		};
		tracingState.span = span;
		return fn(span);
	},
}));

import { METRIC_NAMES } from "../src/metrics/runtime/metric-types";
import {
	type MetricsRecorder,
	NOOP_METRICS_RECORDER,
} from "../src/metrics/runtime/metrics-recorder";
import { SpotterResponseFormat } from "../src/services/types";
import {
	UNANNOUNCED_FILES_TIMEOUT_MS,
	buildFileId,
	buildSpotter3FileDownloadUrl,
	fileExtension,
	parseFileId,
	processSpotter3EventStream,
	processSpotterXEventStream,
} from "../src/streaming-utils";
import { makeReader } from "./servers/helpers";

// Mock storage
function makeMockStorage() {
	const fn = vi.fn(async () => {});
	return {
		appendMessages: fn,
		appendMessagesAndRestartTtl: fn,
	};
}

const INSTANCE_URL = "https://test.thoughtspot.com";
const CONV_ID = "conv-123";
// Pinned clock, stamped on answer iframe URLs as `tsmcpCreatedAt`
const NOW = 1_764_000_000_000;

describe("file ids", () => {
	it("round-trips a conversation id and file id", () => {
		const fileId = buildFileId("conv-1", "report_20261119_SgGd.csv");
		expect(parseFileId(fileId)).toEqual({
			source: "spotter3",
			conversationId: "conv-1",
			tsFileId: "report_20261119_SgGd.csv",
		});
	});

	it.each([
		"not-json",
		"{}",
		'"report.csv"',
		"null",
		// No source, or one this server cannot fetch from.
		JSON.stringify({ conversation_id: "conv-1", ts_file_id: "report.csv" }),
		JSON.stringify({
			source: "other",
			conversation_id: "c",
			ts_file_id: "f",
		}),
		...[
			{ conversation_id: "conv-1" },
			{ conversation_id: "", ts_file_id: "report.csv" },
			{ conversation_id: "conv-1", ts_file_id: 7 },
			// Would resolve to another route.
			{ conversation_id: "..", ts_file_id: "report.csv" },
			{ conversation_id: ".", ts_file_id: "report.csv" },
			{ conversation_id: "conv-1", ts_file_id: ".." },
			{ conversation_id: "a/b", ts_file_id: "report.csv" },
			{ conversation_id: "conv-1", ts_file_id: "..\\report.csv" },
		].map((parts) => JSON.stringify({ source: "spotter3", ...parts })),
	])("rejects %s", (fileId) => {
		expect(parseFileId(fileId)).toBeUndefined();
	});

	it("builds a download URL with each id encoded as one path segment", () => {
		expect(
			buildSpotter3FileDownloadUrl(
				"https://ts.example.com",
				"conv/1",
				"q3 revenue#1.csv",
			),
		).toBe(
			"https://ts.example.com/conversation/v2/conv%2F1/download/q3%20revenue%231.csv",
		);
	});

	it("round-trips a SpotterX file with its artifact version", () => {
		const fileId = buildFileId("session-1", "q3-revenue.csv", "spotterx", 2);
		expect(parseFileId(fileId)).toEqual({
			source: "spotterx",
			conversationId: "session-1",
			tsFileId: "q3-revenue.csv",
			version: 2,
		});
	});

	it.each([undefined, -1, 1.5])(
		"leaves out an artifact version of %s",
		(version) => {
			const fileId = buildFileId("session-1", "a.csv", "spotterx", version);
			expect(JSON.parse(fileId)).not.toHaveProperty("version");
			expect(parseFileId(fileId)).not.toHaveProperty("version");
		},
	);

	it.each(["2&category=ASSETS", -1, 1.5, null])(
		"rejects a file id whose version is not a revision number (%j)",
		(version) => {
			const fileId = JSON.stringify({
				source: "spotterx",
				conversation_id: "session-1",
				ts_file_id: "a.csv",
				version,
			});
			expect(parseFileId(fileId)).toBeUndefined();
		},
	);

	it.each([
		["report.csv", "csv"],
		["Report.PDF", "pdf"],
		["a.b.png", "png"],
		["no-extension", ""],
	])("reads the extension of %s as %j", (fileName, extension) => {
		expect(fileExtension(fileName)).toBe(extension);
	});
});

describe("processSpotter3EventStream file events", () => {
	const fileEvent = {
		id: "KjOhAjVxB2th",
		type: "file",
		group_id: "mCyEcbkDvf5P",
		// A conversation id from the event is not trusted over the stream's own.
		metadata: { conv_id: "another-conversation" },
		files: [
			{
				ts_file_id: "load_time_20261119_082728_SgGd.csv",
				display_name: "load\\_time.csv",
				file_type: "csv",
				created_at: "2026-11-19T08:27:28.422012+00:00",
			},
			{ ts_file_id: "Chart_Ab12.PDF" },
			{ display_name: "no id.csv" },
		],
	};
	const line = `data: ${JSON.stringify([fileEvent])}\n`;

	beforeEach(() => {
		vi.clearAllMocks();
		tracingState.span = undefined;
	});

	it("drops a file event in the simplified format by default", async () => {
		const storage = makeMockStorage();

		await processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.SIMPLIFIED,
			CONV_ID,
			makeReader([line]),
			storage.appendMessages,
		);

		expect(storage.appendMessages).toHaveBeenCalledOnce();
		expect(storage.appendMessages).toHaveBeenCalledWith(CONV_ID, [], true);
		expect(tracingState.span?.setAttributes).toHaveBeenCalledWith(
			expect.objectContaining({ total_messages_ignored: 1 }),
		);
	});

	it("stores one file message per file when files are included", async () => {
		const storage = makeMockStorage();
		const recorder: MetricsRecorder = {
			...NOOP_METRICS_RECORDER,
			count: vi.fn(),
		};

		await processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.SIMPLIFIED,
			CONV_ID,
			makeReader([line]),
			storage.appendMessages,
			recorder,
			false,
			true,
		);

		expect(storage.appendMessages).toHaveBeenCalledWith(CONV_ID, [
			{
				is_thinking: false,
				type: "file",
				file_id: buildFileId(CONV_ID, "load_time_20261119_082728_SgGd.csv"),
				file_name: "load_time.csv",
				file_type: "csv",
				file_download_url: `${INSTANCE_URL}/conversation/v2/${CONV_ID}/download/load_time_20261119_082728_SgGd.csv`,
			},
			{
				is_thinking: false,
				type: "file",
				file_id: buildFileId(CONV_ID, "Chart_Ab12.PDF"),
				file_name: "Chart_Ab12.PDF",
				file_type: "pdf",
				file_download_url: `${INSTANCE_URL}/conversation/v2/${CONV_ID}/download/Chart_Ab12.PDF`,
			},
		]);
		expect(recorder.count).toHaveBeenCalledWith(
			METRIC_NAMES.upstreamStreamMessagesTotal,
			1,
			expect.objectContaining({ message_type: "file" }),
		);
		expect(tracingState.span?.setAttributes).toHaveBeenCalledWith(
			expect.objectContaining({
				total_messages_parsed: 2,
				total_file_messages_parsed: 2,
				// The entry with no ts_file_id.
				total_messages_ignored: 1,
			}),
		);
	});

	it("ignores a file event with no files", async () => {
		const storage = makeMockStorage();
		const emptyLine = `data: ${JSON.stringify([{ type: "file" }])}\n`;

		await processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.SIMPLIFIED,
			CONV_ID,
			makeReader([emptyLine]),
			storage.appendMessages,
			undefined,
			false,
			true,
		);

		expect(storage.appendMessages).toHaveBeenCalledOnce();
		expect(storage.appendMessages).toHaveBeenCalledWith(CONV_ID, [], true);
	});

	it("passes a file event through unchanged in the raw format", async () => {
		const storage = makeMockStorage();

		await processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.RAW,
			CONV_ID,
			makeReader([line]),
			storage.appendMessages,
		);

		expect(storage.appendMessages).toHaveBeenCalledWith(CONV_ID, [fileEvent]);
	});

	it("adds a file_id and download link to each file in the raw format when files are included", async () => {
		const storage = makeMockStorage();

		await processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.RAW,
			CONV_ID,
			makeReader([line]),
			storage.appendMessages,
			undefined,
			false,
			true,
		);

		const [, [rawEvent]] = storage.appendMessages.mock.calls[0] as any;
		// Everything upstream sent is still there.
		expect(rawEvent).toMatchObject({ ...fileEvent, files: expect.any(Array) });
		expect(rawEvent.files).toHaveLength(fileEvent.files.length);
		for (const [index, file] of fileEvent.files.entries()) {
			const tsFileId = (file as { ts_file_id?: string }).ts_file_id;
			expect(rawEvent.files[index]).toEqual(
				tsFileId
					? {
							...file,
							file_id: buildFileId(CONV_ID, tsFileId),
							file_download_url: `${INSTANCE_URL}/conversation/v2/${CONV_ID}/download/${tsFileId}`,
						}
					: file,
			);
		}
		expect(tracingState.span?.setAttributes).toHaveBeenCalledWith(
			expect.objectContaining({ total_file_messages_parsed: 1 }),
		);
	});
});

describe("processSpotter3EventStream files the stream did not announce", () => {
	const announcedFile = {
		ts_file_id: "sales_20261205_024407_DAcN.csv",
		display_name: "sales.csv",
		file_type: "csv",
	};
	const fileLine = (files: object[]) =>
		`data: ${JSON.stringify([{ id: "f1", type: "file", group_id: "g1", files }])}\n`;
	const missedFile = {
		ts_file_id: "result_20261205_024228_NgYT.csv",
		display_name: "result.csv",
		file_type: "csv",
		created_at: "2026-12-05T02:42:28+00:00",
		expired: false,
	};
	const missedFileMessage = {
		is_thinking: false,
		type: "file",
		file_id: buildFileId(CONV_ID, missedFile.ts_file_id),
		file_name: "result.csv",
		file_type: "csv",
		file_download_url: `${INSTANCE_URL}/conversation/v2/${CONV_ID}/download/${missedFile.ts_file_id}`,
	};

	beforeEach(() => {
		vi.clearAllMocks();
		tracingState.span = undefined;
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	const run = (
		lines: string[],
		find: ((announced: ReadonlySet<string>) => Promise<object[]>) | undefined,
		{
			format = SpotterResponseFormat.SIMPLIFIED,
			includeFiles = true,
		}: { format?: SpotterResponseFormat; includeFiles?: boolean } = {},
	) => {
		const storage = makeMockStorage();
		const promise = processSpotter3EventStream(
			INSTANCE_URL,
			format,
			CONV_ID,
			makeReader(lines),
			storage.appendMessages,
			undefined,
			false,
			includeFiles,
			find,
		);
		return { storage, promise };
	};

	it("announces a file the stream repeated only once", async () => {
		const { storage, promise } = run(
			[fileLine([announcedFile]), fileLine([announcedFile])],
			undefined,
		);
		await promise;

		const stored = storage.appendMessages.mock.calls.flatMap(
			([, messages]) => messages as { type: string }[],
		);
		expect(stored.filter((message) => message.type === "file")).toHaveLength(1);
		expect(tracingState.span?.setAttributes).toHaveBeenCalledWith(
			expect.objectContaining({
				total_file_messages_parsed: 1,
				total_messages_ignored: 1,
			}),
		);
	});

	it("announces a file the stream left out, with the conversation marked done", async () => {
		const find = vi.fn(async () => [missedFile]);
		const { storage, promise } = run([], find);
		await promise;

		expect(storage.appendMessages).toHaveBeenCalledOnce();
		expect(storage.appendMessages).toHaveBeenCalledWith(
			CONV_ID,
			[missedFileMessage],
			true,
		);
		expect(tracingState.span?.setAttributes).toHaveBeenCalledWith(
			expect.objectContaining({
				total_file_messages_parsed: 1,
				total_file_messages_recovered: 1,
			}),
		);
	});

	it("tells the lookup which files the stream announced, and skips them", async () => {
		let announcedAtLookup: string[] = [];
		const find = vi.fn(async (announced: ReadonlySet<string>) => {
			announcedAtLookup = [...announced];
			return [announcedFile, missedFile];
		});
		const { storage, promise } = run([fileLine([announcedFile])], find);
		await promise;

		expect(announcedAtLookup).toEqual([announcedFile.ts_file_id]);
		const [, finalMessages, isDone] = storage.appendMessages.mock.calls.at(
			-1,
		) as unknown as [string, object[], boolean];
		expect(isDone).toBe(true);
		expect(finalMessages).toEqual([missedFileMessage]);
	});

	it("skips expired files and files with no id", async () => {
		const find = vi.fn(async () => [
			{ ...missedFile, expired: true },
			{ display_name: "no id.csv" },
		]);
		const { storage, promise } = run([], find);
		await promise;

		expect(storage.appendMessages).toHaveBeenCalledWith(CONV_ID, [], true);
	});

	it("still marks the conversation done when the lookup fails", async () => {
		const find = vi.fn(async () => {
			throw new Error("upstream down");
		});
		const { storage, promise } = run([], find);
		await promise;

		expect(storage.appendMessages).toHaveBeenCalledWith(CONV_ID, [], true);
	});

	it("still marks the conversation done when the lookup hangs", async () => {
		vi.useFakeTimers();
		const find = vi.fn(() => new Promise<object[]>(() => {}));
		const { storage, promise } = run([], find);

		await vi.advanceTimersByTimeAsync(UNANNOUNCED_FILES_TIMEOUT_MS);
		await promise;

		expect(storage.appendMessages).toHaveBeenCalledWith(CONV_ID, [], true);
	});

	it("does not look up files unless files are included", async () => {
		const find = vi.fn(async () => [missedFile]);
		const { storage, promise } = run([], find, { includeFiles: false });
		await promise;

		expect(find).not.toHaveBeenCalled();
		expect(storage.appendMessages).toHaveBeenCalledWith(CONV_ID, [], true);
	});

	it("adds a recovered raw file event in upstream's shape", async () => {
		const find = vi.fn(async () => [missedFile]);
		const { storage, promise } = run([], find, {
			format: SpotterResponseFormat.RAW,
		});
		await promise;

		expect(storage.appendMessages).toHaveBeenCalledWith(
			CONV_ID,
			[
				{
					type: "file",
					recovered: true,
					metadata: { conv_id: CONV_ID },
					files: [
						{
							...missedFile,
							file_id: buildFileId(CONV_ID, missedFile.ts_file_id),
							file_download_url: missedFileMessage.file_download_url,
						},
					],
				},
			],
			true,
		);
	});

	it("passes repeated raw file events through, but does not recover their files", async () => {
		const find = vi.fn(async () => [announcedFile]);
		const { storage, promise } = run(
			[fileLine([announcedFile]), fileLine([announcedFile])],
			find,
			{ format: SpotterResponseFormat.RAW },
		);
		await promise;

		const stored = storage.appendMessages.mock.calls.flatMap(
			([, messages]) => messages as { type: string; recovered?: boolean }[],
		);
		expect(stored.filter((message) => message.type === "file")).toHaveLength(2);
		expect(stored.some((message) => message.recovered)).toBe(false);
	});
});

describe("processSpotter3EventStream", () => {
	let consoleWarnSpy: ReturnType<typeof vi.spyOn>;
	let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		vi.clearAllMocks();
		tracingState.span = undefined;
		consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(Date, "now").mockReturnValue(NOW);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("marks the conversation as done when the stream ends with no data", async () => {
		const storage = makeMockStorage();
		const reader = makeReader([]);

		await processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.SIMPLIFIED,
			CONV_ID,
			reader,
			storage.appendMessages,
		);

		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledOnce();
		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledWith(
			CONV_ID,
			[],
			true,
		);
	});

	it("parses a text event and stores a text message", async () => {
		const storage = makeMockStorage();
		const line = `data: ${JSON.stringify([{ type: "text", content: "Hello world", metadata: { format: "markdown" } }])}\n`;
		const reader = makeReader([line]);

		await processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.SIMPLIFIED,
			CONV_ID,
			reader,
			storage.appendMessages,
		);

		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledWith(CONV_ID, [
			{ is_thinking: false, type: "text", text: "Hello world" },
		]);
		// Final done call
		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledWith(
			CONV_ID,
			[],
			true,
		);
	});

	it("records upstream operation on stream message metrics", async () => {
		const storage = makeMockStorage();
		const recorder: MetricsRecorder = {
			...NOOP_METRICS_RECORDER,
			count: vi.fn(),
		};
		const line = `data: ${JSON.stringify([{ type: "text", content: "Hello world", metadata: { format: "markdown" } }])}\n`;
		const reader = makeReader([line]);

		await processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.SIMPLIFIED,
			CONV_ID,
			reader,
			storage.appendMessages,
			recorder,
		);

		expect(recorder.count).toHaveBeenCalledWith(
			METRIC_NAMES.upstreamStreamMessagesTotal,
			1,
			expect.objectContaining({
				upstream_operation: "send_agent_conversation_message_streaming",
				message_type: "text",
				is_thinking: false,
			}),
		);
	});

	it("sets is_thinking=true on a text event when metadata.type is 'thinking'", async () => {
		const storage = makeMockStorage();
		const line = `data: ${JSON.stringify([{ type: "text", content: "Reasoning...", metadata: { type: "thinking", format: "markdown" } }])}\n`;
		const reader = makeReader([line]);

		await processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.SIMPLIFIED,
			CONV_ID,
			reader,
			storage.appendMessages,
		);

		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledWith(CONV_ID, [
			{ is_thinking: true, type: "text", text: "Reasoning..." },
		]);
	});

	it("parses a text-chunk event and stores a text_chunk message", async () => {
		const storage = makeMockStorage();
		const line = `data: ${JSON.stringify([{ type: "text-chunk", content: "chunk content", metadata: { format: "markdown" } }])}\n`;
		const reader = makeReader([line]);

		await processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.SIMPLIFIED,
			CONV_ID,
			reader,
			storage.appendMessages,
		);

		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledWith(CONV_ID, [
			{ is_thinking: false, type: "text_chunk", text: "chunk content" },
		]);
	});

	it("sets is_thinking=true on a text-chunk event when metadata.type is 'thinking'", async () => {
		const storage = makeMockStorage();
		const line = `data: ${JSON.stringify([{ type: "text-chunk", content: "thinking chunk", metadata: { type: "thinking", format: "markdown" } }])}\n`;
		const reader = makeReader([line]);

		await processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.SIMPLIFIED,
			CONV_ID,
			reader,
			storage.appendMessages,
		);

		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledWith(CONV_ID, [
			{ is_thinking: true, type: "text_chunk", text: "thinking chunk" },
		]);
	});

	it("ignores a text event whose metadata.format is not 'markdown'", async () => {
		const storage = makeMockStorage();
		const line = `data: ${JSON.stringify([{ type: "text", content: "plain text", metadata: { format: "plaintext" } }])}\n`;
		const reader = makeReader([line]);

		await processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.SIMPLIFIED,
			CONV_ID,
			reader,
			storage.appendMessages,
		);

		// Only the terminal done call should have been made (no message stored)
		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledOnce();
		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledWith(
			CONV_ID,
			[],
			true,
		);
		expect(tracingState.span?.setAttributes).toHaveBeenCalledWith({
			spotter_response_format: SpotterResponseFormat.SIMPLIFIED,
			total_messages_parsed: 0,
			total_text_messages_parsed: 0,
			total_answer_messages_parsed: 0,
			total_messages_ignored: 1,
		});
	});

	it("ignores a text event with no metadata.format", async () => {
		const storage = makeMockStorage();
		const line = `data: ${JSON.stringify([{ type: "text", content: "no format", metadata: {} }])}\n`;
		const reader = makeReader([line]);

		await processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.SIMPLIFIED,
			CONV_ID,
			reader,
			storage.appendMessages,
		);

		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledOnce();
		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledWith(
			CONV_ID,
			[],
			true,
		);
		expect(tracingState.span?.setAttributes).toHaveBeenCalledWith({
			spotter_response_format: SpotterResponseFormat.SIMPLIFIED,
			total_messages_parsed: 0,
			total_text_messages_parsed: 0,
			total_answer_messages_parsed: 0,
			total_messages_ignored: 1,
		});
	});

	it("does not record a metric for a text event whose format is not 'markdown'", async () => {
		const storage = makeMockStorage();
		const recorder: MetricsRecorder = {
			...NOOP_METRICS_RECORDER,
			count: vi.fn(),
		};
		const line = `data: ${JSON.stringify([{ type: "text", content: "plain text", metadata: { format: "plaintext" } }])}\n`;
		const reader = makeReader([line]);

		await processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.SIMPLIFIED,
			CONV_ID,
			reader,
			storage.appendMessages,
			recorder,
		);

		expect(recorder.count).not.toHaveBeenCalled();
	});

	it("ignores a text-chunk event whose metadata.format is not 'markdown'", async () => {
		const storage = makeMockStorage();
		const line = `data: ${JSON.stringify([{ type: "text-chunk", content: "plain chunk", metadata: { format: "plaintext" } }])}\n`;
		const reader = makeReader([line]);

		await processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.SIMPLIFIED,
			CONV_ID,
			reader,
			storage.appendMessages,
		);

		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledOnce();
		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledWith(
			CONV_ID,
			[],
			true,
		);
		expect(tracingState.span?.setAttributes).toHaveBeenCalledWith({
			spotter_response_format: SpotterResponseFormat.SIMPLIFIED,
			total_messages_parsed: 0,
			total_text_messages_parsed: 0,
			total_answer_messages_parsed: 0,
			total_messages_ignored: 1,
		});
	});

	it("ignores a text-chunk event with no metadata.format", async () => {
		const storage = makeMockStorage();
		const line = `data: ${JSON.stringify([{ type: "text-chunk", content: "no format chunk", metadata: {} }])}\n`;
		const reader = makeReader([line]);

		await processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.SIMPLIFIED,
			CONV_ID,
			reader,
			storage.appendMessages,
		);

		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledOnce();
		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledWith(
			CONV_ID,
			[],
			true,
		);
		expect(tracingState.span?.setAttributes).toHaveBeenCalledWith({
			spotter_response_format: SpotterResponseFormat.SIMPLIFIED,
			total_messages_parsed: 0,
			total_text_messages_parsed: 0,
			total_answer_messages_parsed: 0,
			total_messages_ignored: 1,
		});
	});

	it("stores only markdown text items when mixed with non-markdown items", async () => {
		const storage = makeMockStorage();
		const items = [
			{ type: "text", content: "keep me", metadata: { format: "markdown" } },
			{ type: "text", content: "drop me", metadata: { format: "plaintext" } },
			{
				type: "text-chunk",
				content: "keep chunk",
				metadata: { format: "markdown" },
			},
			{ type: "text-chunk", content: "drop chunk", metadata: {} },
		];
		const line = `data: ${JSON.stringify(items)}\n`;
		const reader = makeReader([line]);

		await processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.SIMPLIFIED,
			CONV_ID,
			reader,
			storage.appendMessages,
		);

		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledWith(CONV_ID, [
			{ is_thinking: false, type: "text", text: "keep me" },
			{ is_thinking: false, type: "text_chunk", text: "keep chunk" },
		]);
		expect(tracingState.span?.setAttributes).toHaveBeenCalledWith({
			spotter_response_format: SpotterResponseFormat.SIMPLIFIED,
			total_messages_parsed: 2,
			total_text_messages_parsed: 2,
			total_answer_messages_parsed: 0,
			total_messages_ignored: 2,
		});
	});

	it("parses an answer event and constructs the correct iframe URL", async () => {
		const storage = makeMockStorage();
		const metadata = {
			session_id: "sess-1",
			gen_no: 42,
			transaction_id: "txn-1",
			generation_number: 7,
			title: "My Answer",
			sage_query: "show sales",
			worksheet_id: "ws-123",
		};
		const line = `data: ${JSON.stringify([{ id: "msg-1", type: "answer", metadata }])}\n`;
		const reader = makeReader([line]);

		await processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.SIMPLIFIED,
			CONV_ID,
			reader,
			storage.appendMessages,
		);

		const expectedIframeUrl = `${INSTANCE_URL}/?tsmcp=true&tsmcpConvId=${CONV_ID}&tsmcpMessageId=msg-1&tsmcpCreatedAt=${NOW}#/embed/conv-assist-answer?sessionId=sess-1&genNo=42&acSessionId=txn-1&acGenNo=7`;
		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledWith(CONV_ID, [
			{
				is_thinking: false,
				type: "answer",
				answer_id: JSON.stringify({
					session_id: "sess-1",
					gen_no: 42,
					conversation_id: CONV_ID,
					message_id: "msg-1",
				}),
				answer_title: "My Answer",
				answer_data_source_id: "ws-123",
				answer_query: "show sales",
				iframe_url: expectedIframeUrl,
			},
		]);
	});

	it("sets is_thinking=true on an answer event when metadata.type is 'thinking'", async () => {
		const storage = makeMockStorage();
		const metadata = {
			type: "thinking",
			session_id: "sess-2",
			gen_no: 1,
			transaction_id: "txn-2",
			generation_number: 2,
			title: "Thinking Answer",
			sage_query: "show revenue",
		};
		const line = `data: ${JSON.stringify([{ type: "answer", metadata }])}\n`;
		const reader = makeReader([line]);

		await processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.SIMPLIFIED,
			CONV_ID,
			reader,
			storage.appendMessages,
		);

		// No item id, so no `tsmcpMessageId`
		const expectedIframeUrl = `${INSTANCE_URL}/?tsmcp=true&tsmcpConvId=${CONV_ID}&tsmcpCreatedAt=${NOW}#/embed/conv-assist-answer?sessionId=sess-2&genNo=1&acSessionId=txn-2&acGenNo=2`;
		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledWith(CONV_ID, [
			{
				is_thinking: true,
				type: "answer",
				answer_id: JSON.stringify({
					session_id: "sess-2",
					gen_no: 1,
					conversation_id: CONV_ID,
				}),
				answer_title: "Thinking Answer",
				answer_query: "show revenue",
				iframe_url: expectedIframeUrl,
			},
		]);
	});

	it("builds no iframe_url for an answer without metadata, and keeps processing the stream", async () => {
		const storage = makeMockStorage();
		const line = `data: ${JSON.stringify([{ id: "msg-3", type: "answer" }])}\n`;

		await processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.SIMPLIFIED,
			CONV_ID,
			makeReader([line]),
			storage.appendMessages,
		);

		const [, messages] = storage.appendMessagesAndRestartTtl.mock
			.calls[0] as any;
		expect(messages).toHaveLength(1);
		expect(messages[0]).toMatchObject({ type: "answer", is_thinking: false });
		expect(messages[0]).not.toHaveProperty("iframe_url");
		expect(consoleErrorSpy).not.toHaveBeenCalled();
		expect(tracingState.span?.setStatus).toHaveBeenCalledWith(
			expect.objectContaining({ code: SpanStatusCode.OK }),
		);
	});

	it("parses an error event and stores a text message with the display_message", async () => {
		const storage = makeMockStorage();
		const item = {
			type: "error",
			code: "ERR_001",
			message: "internal",
			display_message: "Something went wrong",
		};
		const line = `data: ${JSON.stringify([item])}\n`;
		const reader = makeReader([line]);

		await processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.SIMPLIFIED,
			CONV_ID,
			reader,
			storage.appendMessages,
		);

		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledWith(CONV_ID, [
			{ is_thinking: false, type: "text", text: "Something went wrong" },
		]);
		expect(consoleErrorSpy).toHaveBeenCalledWith(
			"Error event in event stream:",
			JSON.stringify(item),
		);
		expect(tracingState.span?.setStatus).toHaveBeenCalledWith({
			code: SpanStatusCode.ERROR,
			message: `Error event in event stream, error code: ${JSON.stringify(item)}`,
		});
	});

	it("falls back to 'Something went wrong' when error event has no display_message", async () => {
		const storage = makeMockStorage();
		const line = `data: ${JSON.stringify([{ type: "error" }])}\n`;
		const reader = makeReader([line]);

		await processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.SIMPLIFIED,
			CONV_ID,
			reader,
			storage.appendMessages,
		);

		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledWith(CONV_ID, [
			{ is_thinking: false, type: "text", text: "Something went wrong" },
		]);
	});

	it("does not count error events as parsed text messages", async () => {
		const storage = makeMockStorage();
		const line = `data: ${JSON.stringify([{ type: "error", display_message: "Something went wrong" }])}\n`;
		const reader = makeReader([line]);

		await processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.SIMPLIFIED,
			CONV_ID,
			reader,
			storage.appendMessages,
		);

		expect(tracingState.span?.setAttributes).toHaveBeenCalledWith({
			spotter_response_format: SpotterResponseFormat.SIMPLIFIED,
			total_messages_parsed: 0,
			total_text_messages_parsed: 0,
			total_answer_messages_parsed: 0,
			total_messages_ignored: 0,
		});
	});

	it("ignores ack, notification, search_datasets, file, and conv_title events", async () => {
		const storage = makeMockStorage();
		const ignoredTypes = [
			"ack",
			"notification",
			"search_datasets",
			"file",
			"conv_title",
		];
		const items = ignoredTypes.map((type) => ({ type }));
		const line = `data: ${JSON.stringify(items)}\n`;
		const reader = makeReader([line]);

		await processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.SIMPLIFIED,
			CONV_ID,
			reader,
			storage.appendMessages,
		);

		// Only the terminal done call should have been made (no messages stored)
		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledOnce();
		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledWith(
			CONV_ID,
			[],
			true,
		);
	});

	it("ignores blank lines and heartbeat lines", async () => {
		const storage = makeMockStorage();
		// Blank line and heartbeat, then a real message
		const chunk = `\n: heartbeat\ndata: ${JSON.stringify([{ type: "text", content: "hi", metadata: { format: "markdown" } }])}\n`;
		const reader = makeReader([chunk]);

		await processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.SIMPLIFIED,
			CONV_ID,
			reader,
			storage.appendMessages,
		);

		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledWith(CONV_ID, [
			{ is_thinking: false, type: "text", text: "hi" },
		]);
	});

	it("warns and skips lines that don't start with 'data:'", async () => {
		const storage = makeMockStorage();
		const chunk = "unexpected line format\n";
		const reader = makeReader([chunk]);

		await processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.SIMPLIFIED,
			CONV_ID,
			reader,
			storage.appendMessages,
		);

		expect(consoleWarnSpy).toHaveBeenCalledWith(
			"Unknown line in event stream, does not start with 'data:'",
			"unexpected line format",
		);
		// Only done call, no messages stored
		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledOnce();
	});

	it("logs and skips a malformed JSON line, then keeps processing the stream", async () => {
		const storage = makeMockStorage();
		const validLine = `data: ${JSON.stringify([
			{
				type: "text",
				content: "After bad line",
				metadata: { format: "markdown" },
			},
		])}\n`;
		const reader = makeReader([`data: {not valid json}\n${validLine}`]);

		await processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.SIMPLIFIED,
			CONV_ID,
			reader,
			storage.appendMessages,
		);

		expect(consoleErrorSpy).toHaveBeenCalledWith(
			"Failed to parse event stream line:",
			"data: {not valid json}",
			expect.any(Error),
		);
		expect(storage.appendMessages).toHaveBeenCalledTimes(2);
		expect(storage.appendMessages).toHaveBeenNthCalledWith(1, CONV_ID, [
			{ is_thinking: false, type: "text", text: "After bad line" },
		]);
		expect(storage.appendMessages).toHaveBeenNthCalledWith(
			2,
			CONV_ID,
			[],
			true,
		);
		expect(tracingState.span!.setStatus).toHaveBeenCalledWith({
			code: SpanStatusCode.ERROR,
			message: "Failed to parse event stream line: data: {not valid json}",
		});
	});

	it("processes a last line with no trailing newline when the stream ends", async () => {
		const storage = makeMockStorage();
		const line = `data: ${JSON.stringify([
			{ type: "text", content: "No newline", metadata: { format: "markdown" } },
		])}`;
		const reader = makeReader([line]);

		await processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.SIMPLIFIED,
			CONV_ID,
			reader,
			storage.appendMessages,
		);

		expect(storage.appendMessages).toHaveBeenCalledOnce();
		expect(storage.appendMessages).toHaveBeenCalledWith(
			CONV_ID,
			[{ is_thinking: false, type: "text", text: "No newline" }],
			true,
		);
	});

	it("adds a generic error message and marks the conversation done when the reader throws", async () => {
		const storage = makeMockStorage();
		const reader = {
			read: vi.fn().mockRejectedValue(new Error("connection reset")),
		} as unknown as ReadableStreamDefaultReader;

		await processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.SIMPLIFIED,
			CONV_ID,
			reader,
			storage.appendMessages,
		);

		expect(consoleErrorSpy).toHaveBeenCalledWith(
			"Error while processing streaming response:",
			expect.any(Error),
		);
		expect(storage.appendMessages).toHaveBeenCalledOnce();
		expect(storage.appendMessages).toHaveBeenCalledWith(
			CONV_ID,
			[
				{
					is_thinking: false,
					type: "text",
					text: "Something went wrong and the conversation ended early. Please try asking your question again, or create a new conversation if it keeps happening.",
				},
			],
			true,
		);
	});

	it("logs and resolves when storage fails while closing the stream after an error", async () => {
		const appendMessages = vi.fn().mockRejectedValue(new Error("storage down"));
		const line = `data: ${JSON.stringify([
			{ type: "text", content: "Hello", metadata: { format: "markdown" } },
		])}\n`;

		await expect(
			processSpotter3EventStream(
				INSTANCE_URL,
				SpotterResponseFormat.SIMPLIFIED,
				CONV_ID,
				makeReader([line]),
				appendMessages,
			),
		).resolves.toBeUndefined();

		expect(appendMessages).toHaveBeenCalledTimes(2);
		expect(consoleErrorSpy).toHaveBeenCalledWith(
			"Failed to mark conversation done after stream error:",
			expect.any(Error),
		);
	});

	it("handles unknown event types by ignoring them and logging a warning", async () => {
		const storage = makeMockStorage();
		const line = `data: ${JSON.stringify([{ type: "mystery_event" }])}\n`;
		const reader = makeReader([line]);

		await processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.SIMPLIFIED,
			CONV_ID,
			reader,
			storage.appendMessages,
		);

		expect(consoleWarnSpy).toHaveBeenCalledWith(
			"Unknown event in event stream:",
			JSON.stringify({ type: "mystery_event" }),
		);
		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledOnce();
	});

	it("handles multiple chunks and assembles partial lines across reads correctly", async () => {
		const storage = makeMockStorage();
		// Split the data line across two chunks
		const fullLine = `data: ${JSON.stringify([{ type: "text", content: "split message", metadata: { format: "markdown" } }])}`;
		const part1 = fullLine.slice(0, 20);
		const part2 = `${fullLine.slice(20)}\n`;
		const reader = makeReader([part1, part2]);

		await processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.SIMPLIFIED,
			CONV_ID,
			reader,
			storage.appendMessages,
		);

		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledWith(CONV_ID, [
			{ is_thinking: false, type: "text", text: "split message" },
		]);
	});

	it("processes multiple messages from multiple chunks and stores them in order", async () => {
		const storage = makeMockStorage();
		const chunk1 = `data: ${JSON.stringify([{ type: "text", content: "first", metadata: { format: "markdown" } }])}\n`;
		const chunk2 = `data: ${JSON.stringify([{ type: "text-chunk", content: "second", metadata: { format: "markdown" } }])}\n`;
		const reader = makeReader([chunk1, chunk2]);

		await processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.SIMPLIFIED,
			CONV_ID,
			reader,
			storage.appendMessages,
		);

		expect(storage.appendMessagesAndRestartTtl).toHaveBeenNthCalledWith(
			1,
			CONV_ID,
			[{ is_thinking: false, type: "text", text: "first" }],
		);
		expect(storage.appendMessagesAndRestartTtl).toHaveBeenNthCalledWith(
			2,
			CONV_ID,
			[{ is_thinking: false, type: "text_chunk", text: "second" }],
		);
		expect(storage.appendMessagesAndRestartTtl).toHaveBeenNthCalledWith(
			3,
			CONV_ID,
			[],
			true,
		);
	});

	it("processes multiple events in the same line as a batch", async () => {
		const storage = makeMockStorage();
		const items = [
			{ type: "text", content: "one", metadata: { format: "markdown" } },
			{ type: "text-chunk", content: "two", metadata: { format: "markdown" } },
		];
		const chunk = `data: ${JSON.stringify(items)}\n`;
		const reader = makeReader([chunk]);

		await processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.SIMPLIFIED,
			CONV_ID,
			reader,
			storage.appendMessages,
		);

		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledWith(CONV_ID, [
			{ is_thinking: false, type: "text", text: "one" },
			{ is_thinking: false, type: "text_chunk", text: "two" },
		]);
	});

	it("parses a step_notification event and stores a step_notification message", async () => {
		const storage = makeMockStorage();
		const line = `data: ${JSON.stringify([{ type: "notification", code: "TOOL_CALL_NOTIFICATION", metadata: { tool_title: "Running query" } }])}\n`;
		const reader = makeReader([line]);

		await processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.SIMPLIFIED,
			CONV_ID,
			reader,
			storage.appendMessages,
		);

		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledWith(CONV_ID, [
			{ is_thinking: false, type: "step_notification", text: "Running query" },
		]);
		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledWith(
			CONV_ID,
			[],
			true,
		);
	});

	it("sets is_thinking=true on a step_notification event when metadata.type is 'thinking'", async () => {
		const storage = makeMockStorage();
		const line = `data: ${JSON.stringify([{ type: "notification", code: "TOOL_CALL_NOTIFICATION", metadata: { tool_title: "Thinking step", type: "thinking" } }])}\n`;
		const reader = makeReader([line]);

		await processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.SIMPLIFIED,
			CONV_ID,
			reader,
			storage.appendMessages,
		);

		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledWith(CONV_ID, [
			{ is_thinking: true, type: "step_notification", text: "Thinking step" },
		]);
	});

	it("records a step_notification metric for a TOOL_CALL_NOTIFICATION event", async () => {
		const storage = makeMockStorage();
		const recorder: MetricsRecorder = {
			...NOOP_METRICS_RECORDER,
			count: vi.fn(),
		};
		const line = `data: ${JSON.stringify([{ type: "notification", code: "TOOL_CALL_NOTIFICATION", metadata: { tool_title: "Running query" } }])}\n`;
		const reader = makeReader([line]);

		await processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.SIMPLIFIED,
			CONV_ID,
			reader,
			storage.appendMessages,
			recorder,
		);

		expect(recorder.count).toHaveBeenCalledWith(
			METRIC_NAMES.upstreamStreamMessagesTotal,
			1,
			expect.objectContaining({
				upstream_operation: "send_agent_conversation_message_streaming",
				message_type: "step_notification",
				is_thinking: false,
			}),
		);
	});

	it("increments total_text_messages_parsed for a step_notification event", async () => {
		const storage = makeMockStorage();
		const line = `data: ${JSON.stringify([{ type: "notification", code: "TOOL_CALL_NOTIFICATION", metadata: { tool_title: "Running query" } }])}\n`;
		const reader = makeReader([line]);

		await processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.SIMPLIFIED,
			CONV_ID,
			reader,
			storage.appendMessages,
		);

		expect(tracingState.span?.setAttributes).toHaveBeenCalledWith({
			spotter_response_format: SpotterResponseFormat.SIMPLIFIED,
			total_messages_parsed: 1,
			total_text_messages_parsed: 1,
			total_answer_messages_parsed: 0,
			total_messages_ignored: 0,
		});
	});

	it("ignores a notification event when code is not TOOL_CALL_NOTIFICATION", async () => {
		const storage = makeMockStorage();
		const line = `data: ${JSON.stringify([{ type: "notification", code: "OTHER_NOTIFICATION", metadata: { tool_title: "Running query" } }])}\n`;
		const reader = makeReader([line]);

		await processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.SIMPLIFIED,
			CONV_ID,
			reader,
			storage.appendMessages,
		);

		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledOnce();
		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledWith(
			CONV_ID,
			[],
			true,
		);
		expect(tracingState.span?.setAttributes).toHaveBeenCalledWith({
			spotter_response_format: SpotterResponseFormat.SIMPLIFIED,
			total_messages_parsed: 0,
			total_text_messages_parsed: 0,
			total_answer_messages_parsed: 0,
			total_messages_ignored: 1,
		});
	});

	it("ignores a notification event when metadata.tool_title is missing", async () => {
		const storage = makeMockStorage();
		const line = `data: ${JSON.stringify([{ type: "notification", code: "TOOL_CALL_NOTIFICATION", metadata: {} }])}\n`;
		const reader = makeReader([line]);

		await processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.SIMPLIFIED,
			CONV_ID,
			reader,
			storage.appendMessages,
		);

		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledOnce();
		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledWith(
			CONV_ID,
			[],
			true,
		);
		expect(tracingState.span?.setAttributes).toHaveBeenCalledWith({
			spotter_response_format: SpotterResponseFormat.SIMPLIFIED,
			total_messages_parsed: 0,
			total_text_messages_parsed: 0,
			total_answer_messages_parsed: 0,
			total_messages_ignored: 1,
		});
	});
});

describe("processSpotter3EventStream — raw format", () => {
	let consoleWarnSpy: ReturnType<typeof vi.spyOn>;
	let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		vi.clearAllMocks();
		tracingState.span = undefined;
		consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	const processRaw = (
		reader: ReadableStreamDefaultReader,
		storage: ReturnType<typeof makeMockStorage>,
		recorder?: MetricsRecorder,
	) =>
		processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.RAW,
			CONV_ID,
			reader,
			storage.appendMessages,
			recorder,
		);

	it("stores a text event verbatim instead of reshaping it", async () => {
		const storage = makeMockStorage();
		const item = {
			type: "text",
			content: "Hello world",
			metadata: { format: "markdown" },
		};
		const reader = makeReader([`data: ${JSON.stringify([item])}\n`]);

		await processRaw(reader, storage);

		// Raw mode passes the upstream item straight through — no is_thinking/text
		// projection like the simplified format performs.
		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledWith(CONV_ID, [
			item,
		]);
	});

	it("keeps text events that the simplified format drops for non-markdown", async () => {
		const storage = makeMockStorage();
		const plain = {
			type: "text",
			content: "Plain text",
			metadata: { format: "plain" },
		};
		const noFormat = { type: "text", content: "No format at all" };
		const reader = makeReader([`data: ${JSON.stringify([plain, noFormat])}\n`]);

		await processRaw(reader, storage);

		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledWith(CONV_ID, [
			plain,
			noFormat,
		]);
	});

	it("keeps ack, notification, search_datasets, file, and conv_title events", async () => {
		const storage = makeMockStorage();
		const items = [
			{ type: "ack" },
			{ type: "notification", code: "OTHER_NOTIFICATION", metadata: {} },
			{ type: "search_datasets", datasets: ["ds-1"] },
			{ type: "file", url: "https://example.com/f.csv" },
			{ type: "conv_title", title: "Revenue analysis" },
		];
		const reader = makeReader([`data: ${JSON.stringify(items)}\n`]);

		await processRaw(reader, storage);

		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledWith(
			CONV_ID,
			items,
		);
	});

	it("keeps unknown event types without logging a warning", async () => {
		const storage = makeMockStorage();
		const item = { type: "some_future_event_type", payload: { a: 1 } };
		const reader = makeReader([`data: ${JSON.stringify([item])}\n`]);

		await processRaw(reader, storage);

		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledWith(CONV_ID, [
			item,
		]);
		expect(consoleWarnSpy).not.toHaveBeenCalled();
	});

	it("passes an answer event through, synthesizing answer_id but not an iframe url", async () => {
		const storage = makeMockStorage();
		const item = {
			type: "answer",
			metadata: {
				session_id: "sess-1",
				gen_no: 42,
				transaction_id: "txn-1",
				generation_number: 7,
				title: "Revenue by Region",
				sage_query: "revenue by region",
			},
		};
		const reader = makeReader([`data: ${JSON.stringify([item])}\n`]);

		await processRaw(reader, storage);

		const [, messages] = (
			storage.appendMessagesAndRestartTtl as ReturnType<typeof vi.fn>
		).mock.calls[0];
		// Raw mode still synthesizes `answer_id` so the get_session_updates ->
		// create_dashboard handoff keeps working, but does not otherwise reshape
		// the item (e.g. no iframe_url).
		expect(messages).toEqual([
			{
				...item,
				answer_id: JSON.stringify({
					session_id: "sess-1",
					gen_no: 42,
					conversation_id: CONV_ID,
				}),
			},
		]);
		expect(messages[0]).not.toHaveProperty("iframe_url");
	});

	it("passes an error event through unmodified without special logging or span flagging", async () => {
		const storage = makeMockStorage();
		const item = {
			type: "error",
			error_code: "SPOTTER_500",
			display_message: "Something broke upstream",
		};
		const reader = makeReader([`data: ${JSON.stringify([item])}\n`]);

		await processRaw(reader, storage);

		// Raw mode does not reshape the item or apply any error-specific handling;
		// the item is passed through untouched.
		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledWith(CONV_ID, [
			item,
		]);
		expect(consoleErrorSpy).not.toHaveBeenCalled();
		expect(tracingState.span?.setStatus).not.toHaveBeenCalledWith(
			expect.objectContaining({ code: SpanStatusCode.ERROR }),
		);
	});

	it("marks the conversation as done when the stream ends", async () => {
		const storage = makeMockStorage();
		const reader = makeReader([
			`data: ${JSON.stringify([{ type: "text", content: "Hi" }])}\n`,
		]);

		await processRaw(reader, storage);

		expect(storage.appendMessagesAndRestartTtl).toHaveBeenLastCalledWith(
			CONV_ID,
			[],
			true,
		);
	});

	it("stores every item from a multi-item line in a single append", async () => {
		const storage = makeMockStorage();
		const items = [
			{ type: "text", content: "First", metadata: { format: "markdown" } },
			{ type: "ack" },
			{ type: "text", content: "Second", metadata: { format: "plain" } },
		];
		const reader = makeReader([`data: ${JSON.stringify(items)}\n`]);

		await processRaw(reader, storage);

		// One append for the batch, one terminal done call.
		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledTimes(2);
		expect(storage.appendMessagesAndRestartTtl).toHaveBeenNthCalledWith(
			1,
			CONV_ID,
			items,
		);
	});

	it("still skips blank lines and heartbeats", async () => {
		const storage = makeMockStorage();
		const item = { type: "text", content: "After heartbeat" };
		const reader = makeReader([
			`\n: heartbeat\ndata: ${JSON.stringify([item])}\n`,
		]);

		await processRaw(reader, storage);

		expect(storage.appendMessagesAndRestartTtl).toHaveBeenCalledTimes(2);
		expect(storage.appendMessagesAndRestartTtl).toHaveBeenNthCalledWith(
			1,
			CONV_ID,
			[item],
		);
	});

	it("still records per-message metrics and parse counters despite not reshaping messages", async () => {
		const storage = makeMockStorage();
		const recorder: MetricsRecorder = {
			...NOOP_METRICS_RECORDER,
			count: vi.fn(),
		};
		const reader = makeReader([
			`data: ${JSON.stringify([
				{ type: "text", content: "Hi", metadata: { format: "markdown" } },
				{ type: "answer", metadata: { session_id: "s1", gen_no: 1 } },
			])}\n`,
		]);

		await processRaw(reader, storage, recorder);

		// Raw mode does not reshape or per-type classify messages; every item is
		// recorded as `raw_untyped`, while parse counters stay accurate.
		expect(recorder.count).toHaveBeenCalledTimes(2);
		expect(recorder.count).toHaveBeenCalledWith(
			METRIC_NAMES.upstreamStreamMessagesTotal,
			1,
			expect.objectContaining({ message_type: "raw_untyped" }),
		);
		expect(tracingState.span?.setAttributes).toHaveBeenCalledWith({
			spotter_response_format: SpotterResponseFormat.RAW,
			total_messages_parsed: 2,
			total_text_messages_parsed: 1,
			total_answer_messages_parsed: 1,
			total_messages_ignored: 0,
		});
	});
});

describe("suppress-iframes", () => {
	it("builds no iframe_url for answers", async () => {
		const storage = makeMockStorage();
		const line = `data: ${JSON.stringify([
			{
				id: "msg-1",
				type: "answer",
				metadata: { session_id: "s1", gen_no: 2, title: "Headcount" },
			},
		])}\n`;

		await processSpotter3EventStream(
			INSTANCE_URL,
			SpotterResponseFormat.SIMPLIFIED,
			CONV_ID,
			makeReader([line]),
			storage.appendMessages,
			undefined,
			true,
		);

		const [, messages] = storage.appendMessagesAndRestartTtl.mock
			.calls[0] as any;
		expect(messages[0]).not.toHaveProperty("iframe_url");
		expect(messages[0]).toMatchObject({
			type: "answer",
			answer_title: "Headcount",
		});
	});
});

describe("processSpotterXEventStream file markers", () => {
	const sse = (...items: unknown[]) =>
		items.map((item) => `data: ${JSON.stringify(item)}\n\n`).join("");
	// The marker rides an event with no content, so only the raw event has it.
	const fileMarker = (fileRef: Record<string, unknown>) => ({
		result: { raw_event: { custom_metadata: { ts_file_ref: fileRef } } },
	});
	const run = (
		body: string,
		storage: ReturnType<typeof makeMockStorage>,
		includeFiles: boolean,
		format = SpotterResponseFormat.SIMPLIFIED,
		recorder?: MetricsRecorder,
	) =>
		processSpotterXEventStream(
			INSTANCE_URL,
			format,
			CONV_ID,
			makeReader([body]),
			storage.appendMessages,
			recorder,
			false,
			includeFiles,
		);

	beforeEach(() => {
		vi.clearAllMocks();
		tracingState.span = undefined;
	});

	it("drops a file marker when files are not included", async () => {
		const storage = makeMockStorage();

		await run(
			sse(fileMarker({ filename: "q3.csv", ref_id: "f1", version: 0 })),
			storage,
			false,
		);

		expect(storage.appendMessages).toHaveBeenCalledOnce();
		expect(storage.appendMessages).toHaveBeenCalledWith(CONV_ID, [], true);
		expect(tracingState.span?.setAttributes).toHaveBeenCalledWith({
			spotter_response_format: SpotterResponseFormat.SIMPLIFIED,
			total_messages_parsed: 0,
			total_text_messages_parsed: 0,
			total_answer_messages_parsed: 0,
			total_messages_ignored: 1,
		});
	});

	it("does not announce a file in a subfolder, which a file_id can't name", async () => {
		const storage = makeMockStorage();

		await run(
			sse(
				fileMarker({
					filename: "files/reports/q3.csv",
					ref_id: "f1",
					version: 0,
				}),
			),
			storage,
			true,
		);

		expect(storage.appendMessages).toHaveBeenCalledWith(CONV_ID, [], true);
	});

	it("stores a file message for each file, once, with the namespace stripped", async () => {
		const storage = makeMockStorage();
		const recorder: MetricsRecorder = {
			...NOOP_METRICS_RECORDER,
			count: vi.fn(),
		};

		await run(
			sse(
				fileMarker({
					filename: "files/q3-revenue.csv",
					ref_id: "f1",
					version: 0,
				}),
				// The same marker again in the turn.
				fileMarker({
					filename: "files/q3-revenue.csv",
					ref_id: "f1",
					version: 0,
				}),
				// A later revision of the same file is a different download.
				fileMarker({
					filename: "files/q3-revenue.csv",
					ref_id: "f1",
					version: 1,
				}),
				// -1 means "unresolved": ask for the latest.
				fileMarker({ filename: "Chart.PDF", ref_id: "f2", version: -1 }),
				fileMarker({ ref_id: "f3" }),
			),
			storage,
			true,
			SpotterResponseFormat.SIMPLIFIED,
			recorder,
		);

		const stored = storage.appendMessages.mock.calls
			.flatMap((call: unknown[]) => call[1] as unknown[])
			.filter(Boolean);
		expect(stored).toEqual([
			{
				is_thinking: false,
				type: "file",
				file_id: buildFileId(CONV_ID, "q3-revenue.csv", "spotterx", 0),
				file_name: "q3-revenue.csv",
				file_type: "csv",
			},
			{
				is_thinking: false,
				type: "file",
				file_id: buildFileId(CONV_ID, "q3-revenue.csv", "spotterx", 1),
				file_name: "q3-revenue.csv",
				file_type: "csv",
			},
			{
				is_thinking: false,
				type: "file",
				file_id: buildFileId(CONV_ID, "Chart.PDF", "spotterx"),
				file_name: "Chart.PDF",
				file_type: "pdf",
			},
		]);
		expect(recorder.count).toHaveBeenCalledWith(
			METRIC_NAMES.upstreamStreamMessagesTotal,
			1,
			expect.objectContaining({ message_type: "file" }),
		);
		expect(tracingState.span?.setAttributes).toHaveBeenCalledWith(
			expect.objectContaining({
				total_messages_parsed: 3,
				total_file_messages_parsed: 3,
				// The repeated marker and the one with no file name.
				total_messages_ignored: 2,
			}),
		);
	});

	it("passes a file marker through unchanged in the raw format when files are not included", async () => {
		const storage = makeMockStorage();
		const marker = fileMarker({ filename: "q3.csv", ref_id: "f1" });

		await run(sse(marker), storage, false, SpotterResponseFormat.RAW);

		expect(storage.appendMessages).toHaveBeenCalledWith(CONV_ID, [marker]);
	});

	it("adds a file_id to a file marker in the raw format when files are included", async () => {
		const storage = makeMockStorage();
		const marker = fileMarker({
			filename: "files/q3.csv",
			ref_id: "f1",
			version: 2,
		});
		// Only artifacts with a file name get an id.
		const unnamed = fileMarker({ ref_id: "f2" });

		await run(sse(marker, unnamed), storage, true, SpotterResponseFormat.RAW);

		expect(storage.appendMessages).toHaveBeenCalledWith(CONV_ID, [
			{ ...marker, file_id: buildFileId(CONV_ID, "q3.csv", "spotterx", 2) },
			unnamed,
		]);
	});
});

describe("processSpotterXEventStream", () => {
	let consoleWarnSpy: ReturnType<typeof vi.spyOn>;
	let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		vi.clearAllMocks();
		tracingState.span = undefined;
		consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(Date, "now").mockReturnValue(NOW);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	const process = (
		reader: ReadableStreamDefaultReader,
		storage: ReturnType<typeof makeMockStorage>,
		format: SpotterResponseFormat = SpotterResponseFormat.RAW,
		recorder?: MetricsRecorder,
	) =>
		processSpotterXEventStream(
			INSTANCE_URL,
			format,
			CONV_ID,
			reader,
			storage.appendMessages,
			recorder,
		);

	it("marks the conversation as done when the stream ends with no data", async () => {
		const storage = makeMockStorage();

		await process(makeReader([]), storage);

		expect(storage.appendMessages).toHaveBeenCalledOnce();
		expect(storage.appendMessages).toHaveBeenCalledWith(CONV_ID, [], true);
	});

	describe("raw format", () => {
		it("stores each data event verbatim, then marks the conversation done", async () => {
			const storage = makeMockStorage();
			const first = { type: "text", content: "Hello" };
			const second = { type: "tool_call", name: "search", args: { q: "x" } };
			const reader = makeReader([
				`data: ${JSON.stringify(first)}\ndata: ${JSON.stringify(second)}\n`,
			]);

			await process(reader, storage);

			expect(storage.appendMessages).toHaveBeenNthCalledWith(1, CONV_ID, [
				first,
				second,
			]);
			expect(storage.appendMessages).toHaveBeenNthCalledWith(
				2,
				CONV_ID,
				[],
				true,
			);
		});

		it("ignores blank lines, id lines, and empty data lines", async () => {
			const storage = makeMockStorage();
			const item = { type: "text", content: "Hello" };
			const reader = makeReader([
				`id: 1\n\ndata: \ndata:    \ndata: ${JSON.stringify(item)}\n\n`,
			]);

			await process(reader, storage);

			expect(storage.appendMessages).toHaveBeenCalledWith(CONV_ID, [item]);
			expect(consoleWarnSpy).not.toHaveBeenCalled();
		});

		it("ignores SSE comment lines, including keep-alive pings", async () => {
			const storage = makeMockStorage();
			const item = { type: "text", content: "Hello" };
			const reader = makeReader([
				`: ping\n:\n:data: ${JSON.stringify({ hidden: true })}\n`,
				`data: ${JSON.stringify(item)}\n: keep-alive\n`,
			]);

			await process(reader, storage);

			expect(storage.appendMessages).toHaveBeenCalledTimes(2);
			expect(storage.appendMessages).toHaveBeenNthCalledWith(1, CONV_ID, [
				item,
			]);
			expect(storage.appendMessages).toHaveBeenNthCalledWith(
				2,
				CONV_ID,
				[],
				true,
			);
			expect(consoleWarnSpy).not.toHaveBeenCalled();
		});

		it("warns and skips lines that do not start with 'data: '", async () => {
			const storage = makeMockStorage();
			const item = { type: "text", content: "Hello" };
			const reader = makeReader([
				`event: message\ndata: ${JSON.stringify(item)}\n`,
			]);

			await process(reader, storage);

			expect(consoleWarnSpy).toHaveBeenCalledWith(
				"Unknown line in event stream, does not start with 'data:'",
				"event: message",
			);
			expect(storage.appendMessages).toHaveBeenCalledWith(CONV_ID, [item]);
		});

		it("buffers a line split across chunks until it is complete", async () => {
			const storage = makeMockStorage();
			const item = { type: "text", content: "Split across chunks" };
			const line = `data: ${JSON.stringify(item)}\n`;
			const reader = makeReader([line.slice(0, 15), line.slice(15)]);

			await process(reader, storage);

			expect(storage.appendMessages).toHaveBeenCalledTimes(2);
			expect(storage.appendMessages).toHaveBeenNthCalledWith(1, CONV_ID, [
				item,
			]);
			expect(storage.appendMessages).toHaveBeenNthCalledWith(
				2,
				CONV_ID,
				[],
				true,
			);
		});

		it("does not store anything for a chunk with no complete events", async () => {
			const storage = makeMockStorage();
			const reader = makeReader(["id: 1\n\n"]);

			await process(reader, storage);

			expect(storage.appendMessages).toHaveBeenCalledOnce();
			expect(storage.appendMessages).toHaveBeenCalledWith(CONV_ID, [], true);
		});

		it("records a raw_untyped stream message metric per event", async () => {
			const storage = makeMockStorage();
			const recorder: MetricsRecorder = {
				...NOOP_METRICS_RECORDER,
				count: vi.fn(),
			};
			const reader = makeReader([
				`data: ${JSON.stringify({ a: 1 })}\ndata: ${JSON.stringify({ b: 2 })}\n`,
			]);

			await process(reader, storage, SpotterResponseFormat.RAW, recorder);

			expect(recorder.count).toHaveBeenCalledTimes(2);
			expect(recorder.count).toHaveBeenCalledWith(
				METRIC_NAMES.upstreamStreamMessagesTotal,
				1,
				{
					upstream_operation: "send_agent_conversation_message_streaming",
					message_type: "raw_untyped",
					is_thinking: false,
				},
			);
		});

		it("sets is_thinking on the metric only for events with parts and no response text", async () => {
			const storage = makeMockStorage();
			const recorder: MetricsRecorder = {
				...NOOP_METRICS_RECORDER,
				count: vi.fn(),
			};
			const withParts = (parts: unknown[]) => ({
				result: { event: { content: { parts } } },
			});
			const items = [
				// Thinking: thought text and a tool call
				withParts([
					{ text: "Thinking", thought: true },
					{ function_call: { id: "call-1", name: "fetch_data" } },
				]),
				// Thinking: tool response only
				withParts([{ function_response: { id: "call-1" } }]),
				// Not thinking: response text
				withParts([{ text: "Response" }]),
				// Not thinking: mixed thought and response text
				withParts([{ text: "Thinking", thought: true }, { text: "Response" }]),
				// Not thinking: no parts
				{ result: { raw_event: { actions: { end_of_agent: true } } } },
			];
			const reader = makeReader([
				items.map((item) => `data: ${JSON.stringify(item)}\n`).join(""),
			]);

			await process(reader, storage, SpotterResponseFormat.RAW, recorder);

			expect(
				(recorder.count as ReturnType<typeof vi.fn>).mock.calls.map(
					(call) => call[2].is_thinking,
				),
			).toEqual([true, true, false, false, false]);
		});

		it("sets span attributes and an OK status on success", async () => {
			const storage = makeMockStorage();
			const reader = makeReader([
				`data: ${JSON.stringify({ a: 1 })}\ndata: ${JSON.stringify({ b: 2 })}\n`,
			]);

			await process(reader, storage);

			const span = tracingState.span!;
			expect(span.setAttribute).toHaveBeenCalledWith(
				"conversation_id",
				CONV_ID,
			);
			expect(span.setAttributes).toHaveBeenCalledWith({
				spotter_response_format: SpotterResponseFormat.RAW,
				total_messages_parsed: 2,
				total_text_messages_parsed: 2,
				total_answer_messages_parsed: 0,
				total_messages_ignored: 0,
			});
			expect(span.setStatus).toHaveBeenCalledWith({
				code: SpanStatusCode.OK,
				message: "Streaming response concluded successfully",
			});
		});

		it("skips a malformed JSON line, sets an error span status, and keeps processing", async () => {
			const storage = makeMockStorage();
			const item = { type: "text", content: "After bad line" };
			const reader = makeReader([
				`data: {not json\ndata: ${JSON.stringify(item)}\n`,
			]);

			await expect(process(reader, storage)).resolves.toBeUndefined();

			const span = tracingState.span!;
			expect(span.setStatus).toHaveBeenCalledWith({
				code: SpanStatusCode.ERROR,
				message: "Failed to parse event stream line: data: {not json",
			});
			expect(span.setStatus).not.toHaveBeenCalledWith(
				expect.objectContaining({ code: SpanStatusCode.OK }),
			);
			expect(consoleErrorSpy).toHaveBeenCalledWith(
				"Failed to parse event stream line:",
				"data: {not json",
				expect.any(Error),
			);
			expect(storage.appendMessages).toHaveBeenNthCalledWith(1, CONV_ID, [
				item,
			]);
			expect(storage.appendMessages).toHaveBeenNthCalledWith(
				2,
				CONV_ID,
				[],
				true,
			);
		});

		it("processes a last line with no trailing newline when the stream ends", async () => {
			const storage = makeMockStorage();
			const item = { type: "text", content: "No newline" };

			await process(makeReader([`data: ${JSON.stringify(item)}`]), storage);

			expect(storage.appendMessages).toHaveBeenCalledOnce();
			expect(storage.appendMessages).toHaveBeenCalledWith(
				CONV_ID,
				[item],
				true,
			);
		});

		it("sets an error span status and closes the stream with an error message when the reader throws", async () => {
			const storage = makeMockStorage();
			const reader = {
				read: vi.fn().mockRejectedValue(new Error("connection reset")),
			} as unknown as ReadableStreamDefaultReader;

			await process(reader, storage);

			expect(tracingState.span!.setStatus).toHaveBeenCalledWith({
				code: SpanStatusCode.ERROR,
				message: "connection reset",
			});
			expect(storage.appendMessages).toHaveBeenCalledOnce();
			expect(storage.appendMessages).toHaveBeenCalledWith(
				CONV_ID,
				[
					{
						is_thinking: false,
						type: "text",
						text: "Something went wrong and the conversation ended early. Please try asking your question again, or create a new conversation if it keeps happening.",
					},
				],
				true,
			);
		});

		it("logs and resolves when storage fails while closing the stream after an error", async () => {
			const appendMessages = vi
				.fn()
				.mockRejectedValue(new Error("storage down"));
			const item = { type: "text", content: "Hello" };

			await expect(
				process(makeReader([`data: ${JSON.stringify(item)}\n`]), {
					appendMessages,
					appendMessagesAndRestartTtl: appendMessages,
				}),
			).resolves.toBeUndefined();

			expect(appendMessages).toHaveBeenCalledTimes(2);
			expect(consoleErrorSpy).toHaveBeenCalledWith(
				"Failed to mark conversation done after stream error:",
				expect.any(Error),
			);
		});
	});

	describe("simplified format", () => {
		const NLS_ANSWER = {
			title: "Top 10 products",
			session_id: "session-1",
			gen_no: 1,
			transaction_id: "transaction-1",
			generation_number: 2,
			worksheet_id: "worksheet-1",
			sage_query: "top 10 [product] [sales]",
		};
		const EXPECTED_ANSWER = {
			type: "answer",
			answer_id: JSON.stringify({
				session_id: "session-1",
				gen_no: 1,
				conversation_id: CONV_ID,
			}),
			answer_title: "Top 10 products",
			answer_data_source_id: "worksheet-1",
			answer_query: "top 10 [product] [sales]",
			// SpotterX answers have no message id, so no `tsmcpMessageId`
			iframe_url: `${INSTANCE_URL}/?tsmcp=true&tsmcpConvId=${CONV_ID}&tsmcpCreatedAt=${NOW}#/embed/conv-assist-answer?sessionId=session-1&genNo=1&acSessionId=transaction-1&acGenNo=2`,
		};

		// Builds an SSE stream body from stream items, in the SpotterX envelope format
		const sse = (...items: unknown[]) =>
			items.map((item) => `data: ${JSON.stringify(item)}\n\n`).join("");
		const withEvent = (event: Record<string, unknown>) => ({
			result: { event, raw_event: event },
		});
		const withRawEventOnly = (rawEvent: Record<string, unknown>) => ({
			result: { raw_event: rawEvent },
		});
		const withParts = (parts: unknown[], partial?: boolean) =>
			withEvent({
				author: "spotterx__spotter",
				content: { role: "model", parts },
				...(partial !== undefined && { partial }),
			});
		const nlsResponsePart = (callId: string, nlsAnswerText: string) => ({
			function_response: {
				id: callId,
				name: "spotter_tools_fetch_and_visualize_data",
				response: {
					content: [
						{ type: "text", text: "Answer summary" },
						{
							type: "resource",
							annotations: { name: "nls_answer" },
							resource: { mimeType: "application/json", text: nlsAnswerText },
						},
					],
				},
			},
		});
		const inlineRefMarker = (callId: string) =>
			withRawEventOnly({
				author: "spotterx__spotter",
				custom_metadata: {
					ts_inline_tool_ref: {
						function_call_id: callId,
						ref_id: "r1",
						tool_name: "spotter_tools_fetch_and_visualize_data",
					},
				},
			});

		const processSimplified = (
			body: string,
			storage: ReturnType<typeof makeMockStorage>,
			recorder?: MetricsRecorder,
			suppressIframes = false,
		) =>
			processSpotterXEventStream(
				INSTANCE_URL,
				SpotterResponseFormat.SIMPLIFIED,
				CONV_ID,
				makeReader([body]),
				storage.appendMessages,
				recorder,
				suppressIframes,
			);

		// All messages stored across append calls, in order
		const storedMessages = (storage: ReturnType<typeof makeMockStorage>) =>
			storage.appendMessages.mock.calls.flatMap(
				(call) => (call as unknown[])[1] as unknown[],
			);

		const makeRecorder = (): MetricsRecorder => ({
			...NOOP_METRICS_RECORDER,
			count: vi.fn(),
		});
		const metricLabels = (recorder: MetricsRecorder) =>
			(recorder.count as ReturnType<typeof vi.fn>).mock.calls.map(
				(call) => call[2],
			);

		describe("text", () => {
			it("stores partial text as text_chunk messages", async () => {
				const storage = makeMockStorage();

				await processSimplified(
					sse(
						withParts([{ text: "Hello" }], true),
						withParts([{ text: " world" }], true),
					),
					storage,
				);

				expect(storedMessages(storage)).toEqual([
					{ is_thinking: false, type: "text_chunk", text: "Hello" },
					{ is_thinking: false, type: "text_chunk", text: " world" },
				]);
			});

			it("sets is_thinking=true on thought text", async () => {
				const storage = makeMockStorage();

				await processSimplified(
					sse(withParts([{ text: "Let me think", thought: true }], true)),
					storage,
				);

				expect(storedMessages(storage)).toEqual([
					{ is_thinking: true, type: "text_chunk", text: "Let me think" },
				]);
			});

			it("skips the aggregated text in a final event after partial chunks", async () => {
				const storage = makeMockStorage();

				await processSimplified(
					sse(
						withParts([{ text: "I'll hand" }], true),
						withParts([{ text: " this off." }], true),
						withParts([{ text: "I'll hand this off." }], false),
					),
					storage,
				);

				expect(storedMessages(storage)).toEqual([
					{ is_thinking: false, type: "text_chunk", text: "I'll hand" },
					{ is_thinking: false, type: "text_chunk", text: " this off." },
				]);
			});

			it("stores final text as a text message when no partial chunks preceded it", async () => {
				const storage = makeMockStorage();

				await processSimplified(
					sse(withParts([{ text: "Complete response" }])),
					storage,
				);

				expect(storedMessages(storage)).toEqual([
					{ is_thinking: false, type: "text", text: "Complete response" },
				]);
			});

			it("resets after a final event, so a later final event without chunks is stored", async () => {
				const storage = makeMockStorage();

				await processSimplified(
					sse(
						withParts([{ text: "First" }], true),
						withParts([{ text: "First" }], false),
						withParts([{ text: "Second" }], false),
					),
					storage,
				);

				expect(storedMessages(storage)).toEqual([
					{ is_thinking: false, type: "text_chunk", text: "First" },
					{ is_thinking: false, type: "text", text: "Second" },
				]);
			});

			it("tracks thinking and final text separately when skipping repeated text", async () => {
				const storage = makeMockStorage();

				await processSimplified(
					sse(
						withParts([{ text: "Let me check", thought: true }], true),
						withParts([
							{ text: "Let me check", thought: true },
							{ text: "Done." },
						]),
						withParts([{ text: "Answer" }], true),
						withParts([
							{ text: "Unstreamed thought", thought: true },
							{ text: "Answer" },
						]),
					),
					storage,
				);

				expect(storedMessages(storage)).toEqual([
					{ is_thinking: true, type: "text_chunk", text: "Let me check" },
					{ is_thinking: false, type: "text", text: "Done." },
					{ is_thinking: false, type: "text_chunk", text: "Answer" },
					{ is_thinking: true, type: "text", text: "Unstreamed thought" },
				]);
			});

			it("ignores empty text chunks", async () => {
				const storage = makeMockStorage();

				await processSimplified(sse(withParts([{ text: "" }], true)), storage);

				expect(storage.appendMessages).toHaveBeenCalledOnce();
				expect(storage.appendMessages).toHaveBeenCalledWith(CONV_ID, [], true);
			});
		});

		describe("tool calls", () => {
			it("stores a step_notification for a named tool call", async () => {
				const storage = makeMockStorage();

				await processSimplified(
					sse(
						withParts([
							{
								function_call: {
									id: "call-1",
									name: "get_memory",
									args: { query: "x" },
								},
							},
						]),
					),
					storage,
				);

				expect(storedMessages(storage)).toEqual([
					{ is_thinking: true, type: "step_notification", text: "get_memory" },
				]);
			});

			it("stores one step_notification per tool call ID, ignoring repeats and progress updates", async () => {
				const storage = makeMockStorage();

				await processSimplified(
					sse(
						withParts(
							[{ function_call: { id: "call-1", name: "fetch_data" } }],
							true,
						),
						withParts([
							{ function_call: { id: "call-1", name: "fetch_data", args: {} } },
						]),
						withParts(
							[
								{
									text: '[fetch_data] {"code":"nls_start"}',
									thought: true,
									function_call: { id: "call-1" },
								},
							],
							true,
						),
						withParts([
							{ function_call: { id: "call-2", name: "get_memory" } },
						]),
					),
					storage,
				);

				expect(storedMessages(storage)).toEqual([
					{ is_thinking: true, type: "step_notification", text: "fetch_data" },
					{ is_thinking: true, type: "step_notification", text: "get_memory" },
				]);
			});

			it("ignores a tool call with no ID", async () => {
				const storage = makeMockStorage();

				await processSimplified(
					sse(withParts([{ function_call: { name: "get_memory" } }])),
					storage,
				);

				expect(storedMessages(storage)).toEqual([]);
			});

			it("stores the step_notification of a final event that also repeats streamed thought text", async () => {
				const storage = makeMockStorage();

				await processSimplified(
					sse(
						withParts([{ text: "Fetching data.", thought: true }], true),
						withParts([
							{ text: "Fetching data.", thought: true },
							{ function_call: { id: "call-1", name: "fetch_data" } },
						]),
					),
					storage,
				);

				expect(storedMessages(storage)).toEqual([
					{ is_thinking: true, type: "text_chunk", text: "Fetching data." },
					{ is_thinking: true, type: "step_notification", text: "fetch_data" },
				]);
			});
		});

		describe("answers", () => {
			it("stores a thinking answer from a tool response's nls_answer resource", async () => {
				const storage = makeMockStorage();

				await processSimplified(
					sse(
						withParts([nlsResponsePart("call-1", JSON.stringify(NLS_ANSWER))]),
					),
					storage,
				);

				expect(storedMessages(storage)).toEqual([
					{ is_thinking: true, ...EXPECTED_ANSWER },
				]);
			});

			it("re-emits a thinking answer as a final answer when a raw_event marker references it", async () => {
				const storage = makeMockStorage();
				// The clock moves after the answer is parsed: the re-emitted answer must keep
				// the time it was first parsed in `tsmcpCreatedAt`
				vi.spyOn(Date, "now")
					.mockReturnValueOnce(NOW)
					.mockReturnValue(NOW + 1);

				await processSimplified(
					sse(
						withParts([nlsResponsePart("call-1", JSON.stringify(NLS_ANSWER))]),
						withParts([{ text: "Here are the results." }], true),
						inlineRefMarker("call-1"),
					),
					storage,
				);

				expect(storedMessages(storage)).toEqual([
					{ is_thinking: true, ...EXPECTED_ANSWER },
					{
						is_thinking: false,
						type: "text_chunk",
						text: "Here are the results.",
					},
					{ is_thinking: false, ...EXPECTED_ANSWER },
				]);
			});

			it("reads a marker from the typed event's custom_metadata", async () => {
				const storage = makeMockStorage();

				await processSimplified(
					sse(
						withParts([nlsResponsePart("call-1", JSON.stringify(NLS_ANSWER))]),
						{
							result: {
								event: {
									custom_metadata: {
										ts_inline_tool_ref: { function_call_id: "call-1" },
									},
								},
							},
						},
					),
					storage,
				);

				expect(storedMessages(storage)).toEqual([
					{ is_thinking: true, ...EXPECTED_ANSWER },
					{ is_thinking: false, ...EXPECTED_ANSWER },
				]);
			});

			it("keeps an unreferenced answer as thinking only, and ignores a marker for an unknown call", async () => {
				const storage = makeMockStorage();
				const discarded = { ...NLS_ANSWER, session_id: "discarded" };

				await processSimplified(
					sse(
						withParts([nlsResponsePart("call-1", JSON.stringify(discarded))]),
						withParts([nlsResponsePart("call-2", JSON.stringify(NLS_ANSWER))]),
						inlineRefMarker("call-2"),
						inlineRefMarker("call-unknown"),
					),
					storage,
				);

				const answers = storedMessages(storage) as {
					is_thinking: boolean;
					answer_id: string;
				}[];
				expect(
					answers.map((answer) => [
						answer.is_thinking,
						JSON.parse(answer.answer_id).session_id,
					]),
				).toEqual([
					[true, "discarded"],
					[true, "session-1"],
					[false, "session-1"],
				]);
			});

			it("ignores tool responses without an nls_answer resource", async () => {
				const storage = makeMockStorage();

				await processSimplified(
					sse(
						withParts([
							{
								function_response: {
									id: "call-1",
									name: "get_memory",
									response: { content: [{ type: "text", text: "{}" }] },
								},
							},
							// A clarification resource instructs the agent to ask the user, it is
							// not itself a question to the user
							{
								function_response: {
									id: "call-2",
									name: "spotter_tools_search_datasets",
									response: {
										content: [
											{
												type: "resource",
												annotations: { name: "clarification" },
												resource: {
													mimeType: "application/json",
													text: JSON.stringify({
														status: "needs_clarification",
														questions: [{ id: "q1", text: "Which dataset?" }],
													}),
												},
											},
										],
									},
								},
							},
						]),
					),
					storage,
				);

				expect(storedMessages(storage)).toEqual([]);
			});

			it("ignores an nls_answer that is not valid JSON and logs an error", async () => {
				const storage = makeMockStorage();

				await processSimplified(
					sse(withParts([nlsResponsePart("call-1", "{not json")])),
					storage,
				);

				expect(storedMessages(storage)).toEqual([]);
				expect(consoleErrorSpy).toHaveBeenCalledWith(
					"Failed to parse SpotterX NLS answer:",
					expect.any(String),
					expect.any(SyntaxError),
				);
			});

			it("builds no iframe_url when iframes are suppressed", async () => {
				const storage = makeMockStorage();

				await processSimplified(
					sse(
						withParts([nlsResponsePart("call-1", JSON.stringify(NLS_ANSWER))]),
						inlineRefMarker("call-1"),
					),
					storage,
					undefined,
					true,
				);

				const messages = storedMessages(storage);
				expect(messages).toHaveLength(2);
				for (const message of messages) {
					expect(message).not.toHaveProperty("iframe_url");
					expect(message).toMatchObject({ type: "answer" });
				}
			});
		});

		describe("questions", () => {
			const DATASET_QUESTION = {
				id: "dataset_choice",
				text: "Which dataset(s) should I use to answer this? Pick all that apply.",
				options: ["Retail - Apparel", "Dunder Mifflin Sales"],
				multi_select: true,
				required: true,
				allow_free_text: true,
			};
			const askUserCallPart = (questions: unknown[]) => ({
				function_call: {
					id: "call-ask",
					name: "ask_user_disambiguation",
					args: { questions },
				},
			});
			const askUserResponsePart = (questions: unknown[], status: string) => ({
				function_response: {
					id: "call-ask",
					name: "ask_user_disambiguation",
					response: { questions, status },
				},
			});

			it("stores a question when ask_user_disambiguation awaits user input, with no step_notification for its call", async () => {
				const storage = makeMockStorage();
				const recorder = makeRecorder();

				await processSimplified(
					sse(
						withParts([askUserCallPart([DATASET_QUESTION])]),
						withParts([
							askUserResponsePart(
								[{ ...DATASET_QUESTION, render_target: "default" }],
								"awaiting_user_input",
							),
						]),
					),
					storage,
					recorder,
				);

				expect(storedMessages(storage)).toEqual([
					{
						is_thinking: false,
						type: "question",
						text: DATASET_QUESTION.text,
						options: DATASET_QUESTION.options,
						multi_select: true,
						allow_free_text: true,
					},
				]);
				expect(metricLabels(recorder)).toEqual([
					expect.objectContaining({
						message_type: "question",
						is_thinking: false,
					}),
				]);
			});

			it("stores one question per question with text, normalizing options and missing flags", async () => {
				const storage = makeMockStorage();

				await processSimplified(
					sse(
						withParts([
							askUserResponsePart(
								[
									{
										id: "q1",
										text: "Which region?",
										options: [
											"West",
											{ value: "East", label: "East region" },
											{ label: "No value" },
										],
									},
									{ id: "q2", text: "Anything else to consider?" },
									{ id: "q3", options: ["Ignored, no text"] },
								],
								"awaiting_user_input",
							),
						]),
					),
					storage,
				);

				expect(storedMessages(storage)).toEqual([
					{
						is_thinking: false,
						type: "question",
						text: "Which region?",
						options: ["West", "East"],
						multi_select: false,
						allow_free_text: false,
					},
					{
						is_thinking: false,
						type: "question",
						text: "Anything else to consider?",
						options: [],
						multi_select: false,
						allow_free_text: false,
					},
				]);
			});

			it("ignores ask_user_disambiguation responses that are not awaiting input or have no questions", async () => {
				const storage = makeMockStorage();

				await processSimplified(
					sse(
						withParts([askUserResponsePart([DATASET_QUESTION], "completed")]),
						withParts([askUserResponsePart([], "awaiting_user_input")]),
					),
					storage,
				);

				expect(storedMessages(storage)).toEqual([]);
			});
		});

		describe("errors", () => {
			it("stores a stream-level error's message and flags the span", async () => {
				const storage = makeMockStorage();
				const recorder = makeRecorder();
				const item = {
					result: { error: { code: 409, message: "Session busy" } },
				};

				await processSimplified(sse(item), storage, recorder);

				expect(storedMessages(storage)).toEqual([
					{ is_thinking: false, type: "text", text: "Session busy" },
				]);
				expect(tracingState.span!.setStatus).toHaveBeenCalledWith({
					code: SpanStatusCode.ERROR,
					message: `Error event in event stream: ${JSON.stringify(item)}`,
				});
				expect(tracingState.span!.setStatus).not.toHaveBeenCalledWith(
					expect.objectContaining({ code: SpanStatusCode.OK }),
				);
				expect(metricLabels(recorder)).toEqual([
					expect.objectContaining({
						message_type: "error",
						is_thinking: false,
					}),
				]);
				expect(consoleErrorSpy).toHaveBeenCalled();
			});

			it("stores an agent error's error_message", async () => {
				const storage = makeMockStorage();

				await processSimplified(
					sse(
						withEvent({
							error_code: "MODEL_ERROR",
							error_message: "Model failed",
							custom_metadata: { __ba_error: { display_message: "Ignored" } },
						}),
					),
					storage,
				);

				expect(storedMessages(storage)).toEqual([
					{ is_thinking: false, type: "text", text: "Model failed" },
				]);
			});

			it("falls back to the __ba_error display_message on the typed event", async () => {
				const storage = makeMockStorage();

				await processSimplified(
					sse({
						result: {
							event: {
								error_code: "MODEL_ERROR",
								custom_metadata: {
									__ba_error: { display_message: "From event" },
								},
							},
						},
					}),
					storage,
				);

				expect(storedMessages(storage)).toEqual([
					{ is_thinking: false, type: "text", text: "From event" },
				]);
			});

			it("falls back to the __ba_error display_message on the raw_event", async () => {
				const storage = makeMockStorage();

				await processSimplified(
					sse({
						result: {
							event: { error_code: "MODEL_ERROR" },
							raw_event: {
								error_code: "MODEL_ERROR",
								custom_metadata: {
									__ba_error: { display_message: "From raw event" },
								},
							},
						},
					}),
					storage,
				);

				expect(storedMessages(storage)).toEqual([
					{ is_thinking: false, type: "text", text: "From raw event" },
				]);
			});

			it("falls back to 'Something went wrong' when the error has no message", async () => {
				const storage = makeMockStorage();

				await processSimplified(
					sse(withEvent({ error_code: "MODEL_ERROR" })),
					storage,
				);

				expect(storedMessages(storage)).toEqual([
					{ is_thinking: false, type: "text", text: "Something went wrong" },
				]);
			});

			it("keeps processing events after an error", async () => {
				const storage = makeMockStorage();

				await processSimplified(
					sse(
						withEvent({ error_code: "MODEL_ERROR", error_message: "Failed" }),
						withParts([{ text: "Continuing" }]),
					),
					storage,
				);

				expect(storedMessages(storage)).toEqual([
					{ is_thinking: false, type: "text", text: "Failed" },
					{ is_thinking: false, type: "text", text: "Continuing" },
				]);
			});
		});

		describe("ignored events", () => {
			it("ignores events with only state changes", async () => {
				const storage = makeMockStorage();

				await processSimplified(
					sse(
						withRawEventOnly({
							author: "TitleGenerator",
							actions: { state_delta: { __title: "Top 10 Products" } },
						}),
						withRawEventOnly({
							author: "spotterx",
							actions: { end_of_agent: true },
						}),
					),
					storage,
				);

				expect(storage.appendMessages).toHaveBeenCalledOnce();
				expect(storage.appendMessages).toHaveBeenCalledWith(CONV_ID, [], true);
			});

			it("warns about and ignores an item with no event", async () => {
				const storage = makeMockStorage();
				const item = { unexpected: true };

				await processSimplified(sse(item), storage);

				expect(storedMessages(storage)).toEqual([]);
				expect(consoleWarnSpy).toHaveBeenCalledWith(
					"Unknown event in event stream:",
					JSON.stringify(item),
				);
			});
		});

		it("records metrics and span counters for each message type", async () => {
			const storage = makeMockStorage();
			const recorder = makeRecorder();

			await processSimplified(
				sse(
					// Parsed: text chunk
					withParts([{ text: "Thinking", thought: true }], true),
					// Parsed: step notification
					withParts([{ function_call: { id: "call-1", name: "fetch_data" } }]),
					// Ignored: progress update
					withParts(
						[
							{
								text: "[fetch_data] {}",
								thought: true,
								function_call: { id: "call-1" },
							},
						],
						true,
					),
					// Parsed: thinking answer
					withParts([nlsResponsePart("call-1", JSON.stringify(NLS_ANSWER))]),
					// Parsed: final answer
					inlineRefMarker("call-1"),
					// Ignored: state-only event
					withRawEventOnly({ actions: { end_of_agent: true } }),
				),
				storage,
				recorder,
			);

			const operation = "send_agent_conversation_message_streaming";
			expect(metricLabels(recorder)).toEqual([
				{
					upstream_operation: operation,
					message_type: "text_chunk",
					is_thinking: true,
				},
				{
					upstream_operation: operation,
					message_type: "step_notification",
					is_thinking: true,
				},
				{
					upstream_operation: operation,
					message_type: "answer",
					is_thinking: true,
				},
				{
					upstream_operation: operation,
					message_type: "answer",
					is_thinking: false,
				},
			]);
			expect(tracingState.span!.setAttributes).toHaveBeenCalledWith({
				spotter_response_format: SpotterResponseFormat.SIMPLIFIED,
				total_messages_parsed: 4,
				total_text_messages_parsed: 2,
				total_answer_messages_parsed: 2,
				total_messages_ignored: 2,
			});
			expect(tracingState.span!.setStatus).toHaveBeenCalledWith({
				code: SpanStatusCode.OK,
				message: "Streaming response concluded successfully",
			});
		});

		it("converts a full turn in stream order", async () => {
			const storage = makeMockStorage();

			await processSimplified(
				sse(
					withRawEventOnly({
						author: "TitleGenerator",
						actions: { state_delta: { __title: "Top 10 Products" } },
					}),
					withParts([{ text: "I'll hand this" }], true),
					withParts([{ text: " to the data agent." }], true),
					withParts([{ text: "I'll hand this to the data agent." }], false),
					withParts([{ text: "Let me fetch that.", thought: true }], true),
					withParts([
						{ text: "Let me fetch that.", thought: true },
						{ function_call: { id: "call-1", name: "fetch_data", args: {} } },
					]),
					withParts(
						[
							{
								text: '[fetch_data] {"code":"nls_start"}',
								thought: true,
								function_call: { id: "call-1" },
							},
						],
						true,
					),
					withParts([nlsResponsePart("call-1", JSON.stringify(NLS_ANSWER))]),
					withParts([{ text: "Here are the top products." }], true),
					withParts([{ text: "Here are the top products." }], false),
					inlineRefMarker("call-1"),
					withRawEventOnly({ actions: { end_of_agent: true } }),
				),
				storage,
			);

			expect(storedMessages(storage)).toEqual([
				{ is_thinking: false, type: "text_chunk", text: "I'll hand this" },
				{ is_thinking: false, type: "text_chunk", text: " to the data agent." },
				{ is_thinking: true, type: "text_chunk", text: "Let me fetch that." },
				{ is_thinking: true, type: "step_notification", text: "fetch_data" },
				{ is_thinking: true, ...EXPECTED_ANSWER },
				{
					is_thinking: false,
					type: "text_chunk",
					text: "Here are the top products.",
				},
				{ is_thinking: false, ...EXPECTED_ANSWER },
			]);
			expect(storage.appendMessages).toHaveBeenLastCalledWith(
				CONV_ID,
				[],
				true,
			);
		});

		it("still marks the conversation done when the stream has no events", async () => {
			const storage = makeMockStorage();

			await process(makeReader([]), storage, SpotterResponseFormat.SIMPLIFIED);

			expect(storage.appendMessages).toHaveBeenCalledOnce();
			expect(storage.appendMessages).toHaveBeenCalledWith(CONV_ID, [], true);
		});
	});
});
