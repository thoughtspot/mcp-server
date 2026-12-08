import { type Span, SpanStatusCode } from "@opentelemetry/api";
import type { MetricsRecorder } from "./metrics/runtime/metrics-recorder";
import {
	UPSTREAM_OPERATION_NAMES,
	recordUpstreamStreamMessageMetric,
} from "./metrics/runtime/tool-metrics";
import { withSpan } from "./metrics/tracing/tracing-utils";
import { buildAnswerId } from "./services/answer-id-utils";
import {
	type Message,
	type QuestionMessage,
	type RawMessage,
	SpotterResponseFormat,
} from "./services/types";

/*
 * Called after a fatal stream processing error. Adds a generic error message and marks the
 * conversation done, so the host agent stop waiting for more messages.
 */
async function closeStreamOnFatalError(
	conversationId: string,
	appendStoredMessages: (
		conversationId: string,
		messages: (Message | RawMessage)[],
		isDone?: boolean,
	) => Promise<void>,
) {
	try {
		await appendStoredMessages(
			conversationId,
			[
				{
					is_thinking: false,
					type: "text",
					text: "Something went wrong and the conversation ended early. Please try asking your question again, or create a new conversation if it keeps happening.",
				},
			],
			true,
		);
	} catch (appendError) {
		console.error(
			"Failed to mark conversation done after stream error:",
			appendError,
		);
	}
}

// Which agent backend holds a file. get_file routes on it, so a file id stays
// valid if the connection later moves to another backend.
export type FileSource = "spotter3" | "spotterx";
const FILE_SOURCES: readonly string[] = [
	"spotter3",
	"spotterx",
] satisfies FileSource[];

// What a file id names. `version` pins a SpotterX artifact revision; Spotter 3
// files have none.
export interface FileRef {
	source: FileSource;
	conversationId: string;
	tsFileId: string;
	version?: number;
}

// Names a file by its backend, conversation and upstream file id, so get_file
// needs one value and the parts cannot be mismatched. Parsed by `parseFileId`.
export function buildFileId(
	conversationId: string,
	tsFileId: string,
	source: FileSource = "spotter3",
	version?: number,
): string {
	return JSON.stringify({
		source,
		conversation_id: conversationId,
		ts_file_id: tsFileId,
		...(isArtifactVersion(version) && { version }),
	});
}

// SpotterX sends -1 for "unresolved", which is not a revision to ask for.
function isArtifactVersion(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

// One URL path segment: not empty, no separator, and not a dot segment, which
// a URL parser would resolve to a different route.
function isPathSegment(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value !== "" &&
		value !== "." &&
		value !== ".." &&
		!/[/\\]/.test(value)
	);
}

export function parseFileId(fileId: string): FileRef | undefined {
	try {
		const parsed = JSON.parse(fileId);
		// A version that is there must be a revision number; don't turn a bad one
		// into a request for the latest revision.
		const hasVersion = parsed !== null && Object.hasOwn(parsed, "version");
		if (
			(!hasVersion || isArtifactVersion(parsed.version)) &&
			FILE_SOURCES.includes(parsed?.source) &&
			isPathSegment(parsed.conversation_id) &&
			isPathSegment(parsed.ts_file_id)
		) {
			return {
				source: parsed.source,
				conversationId: parsed.conversation_id,
				tsFileId: parsed.ts_file_id,
				...(hasVersion && { version: parsed.version }),
			};
		}
	} catch {
		// Not JSON: fall through.
	}
	return undefined;
}

// The ThoughtSpot route that serves a Spotter 3 file. It authenticates with the
// ThoughtSpot session cookie, so a browser signed in to ThoughtSpot can open
// it and the file never passes through the MCP client.
export function buildSpotter3FileDownloadUrl(
	instanceUrl: string,
	conversationId: string,
	tsFileId: string,
): string {
	return `${instanceUrl}/conversation/v2/${encodeURIComponent(conversationId)}/download/${encodeURIComponent(tsFileId)}`;
}

// The name a Spotter 3 file was saved under, without the timestamp and random suffix
// Spotter 3 adds to make it unique: "sales_20261205_034133_nGS5.csv" -> "sales.csv".
// The one source of a Spotter 3 file's name, so updates and get_file agree.
export function displayFileName(tsFileId: string): string {
	return tsFileId.replace(/_\d{8}_\d{6}_[A-Za-z0-9_-]{4}(?=\.[^.]+$)/, "");
}

// Lower-case extension of a file name, without the dot ("" when there is none).
export function fileExtension(fileName: string): string {
	const dot = fileName.lastIndexOf(".");
	return dot === -1 ? "" : fileName.slice(dot + 1).toLowerCase();
}

interface Spotter3FileItem {
	ts_file_id?: string;
	display_name?: string;
	file_type?: string;
	created_at?: string;
	expired?: boolean;
}

/**
 * Finds files the Analytics Agent produced in this turn that the stream has not announced.
 * Given the ids already announced, so it can leave them out.
 */
export type FindUnannouncedSpotter3Files = (
	announced: ReadonlySet<string>,
) => Promise<Spotter3FileItem[]>;

/**
 * How long the end of a Spotter 3 stream waits for the conversation's file list. The
 * conversation is only marked done after it, so a slow lookup must not hold that up.
 */
export const UNANNOUNCED_FILES_TIMEOUT_MS = 10_000;

// The simplified `file` message for one Spotter 3 file.
function spotter3FileMessage(
	instanceUrl: string,
	conversationId: string,
	file: Spotter3FileItem & { ts_file_id: string },
	isThinking: boolean,
): Message {
	return {
		is_thinking: isThinking,
		type: "file",
		file_id: buildFileId(conversationId, file.ts_file_id),
		file_name: displayFileName(file.ts_file_id),
		file_type: (file.file_type || fileExtension(file.ts_file_id)).toLowerCase(),
		file_download_url: buildSpotter3FileDownloadUrl(
			instanceUrl,
			conversationId,
			file.ts_file_id,
		),
	};
}

// A Spotter 3 file with the file_id get_file takes and its download link added.
function withSpotter3FileIds(
	instanceUrl: string,
	conversationId: string,
	file: Spotter3FileItem & { ts_file_id: string },
) {
	return {
		...file,
		file_id: buildFileId(conversationId, file.ts_file_id),
		file_download_url: buildSpotter3FileDownloadUrl(
			instanceUrl,
			conversationId,
			file.ts_file_id,
		),
	};
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	return Promise.race([
		promise,
		new Promise<T>((_, reject) => {
			timer = setTimeout(
				() => reject(new Error(`Timed out after ${ms} ms`)),
				ms,
			);
		}),
	]).finally(() => clearTimeout(timer));
}

/*
 * Build the embeddable URL for an answer. The hash carries the answer's session ids, which
 * expire 8 hours after the answer is created. The `tsmcp*` query params let the Visual Embed
 * SDK regenerate the answer once they have expired, so the host can store this URL and render
 * it as-is later:
 * - `tsmcpConvId`: the conversation that produced the answer
 * - `tsmcpMessageId`: Spotter 3 only, the answer's message in that conversation. SpotterX
 *   answers have none and are rebuilt from the recipe keyed by the hash's session ids
 * - `tsmcpCreatedAt`: when the answer was produced, in epoch milliseconds
 */
function buildAnswerIframeUrl(
	instanceUrl: string,
	shortLivedAnswerMetadata: {
		session_id?: string;
		gen_no?: number;
		transaction_id?: string;
		generation_number?: number;
	},
	answerReloadMetadata: {
		conversationId: string;
		messageId?: string;
		createdAt: number;
	},
): string {
	const queryParams = new URLSearchParams({
		tsmcp: "true",
		tsmcpConvId: answerReloadMetadata.conversationId,
	});
	if (answerReloadMetadata.messageId) {
		queryParams.set("tsmcpMessageId", answerReloadMetadata.messageId);
	}
	queryParams.set("tsmcpCreatedAt", String(answerReloadMetadata.createdAt));
	return `${instanceUrl}/?${queryParams}#/embed/conv-assist-answer?sessionId=${shortLivedAnswerMetadata.session_id}&genNo=${shortLivedAnswerMetadata.gen_no}&acSessionId=${shortLivedAnswerMetadata.transaction_id}&acGenNo=${shortLivedAnswerMetadata.generation_number}`;
}

/*
 * Parses the event stream for a Spotter 3 conversation. Converts the stream into discrete
 * events, which are stored in the conversation storage server for later retrieval.
 */
export const processSpotter3EventStream = async (
	instanceUrl: string,
	spotterResponseFormat: SpotterResponseFormat,
	conversationId: string,
	streamingResponseReader: ReadableStreamDefaultReader,
	appendStoredMessages: (
		conversationId: string,
		messages: (Message | RawMessage)[],
		isDone?: boolean,
	) => Promise<void>,
	recorder?: MetricsRecorder,
	suppressIframes = false,
	// Announce files: `file` messages in the simplified format, a `file_id` on
	// each file in the raw format. Off unless the caller can fetch them with
	// get_file, so the client is not offered a file it cannot read.
	includeFiles = false,
	// Upstream does not always stream a `file` event for a file it produced. When files
	// are included, this is asked once the stream ends for the turn's files the stream
	// left out, and each is announced before the conversation is marked done.
	findUnannouncedFiles?: FindUnannouncedSpotter3Files,
) => {
	return await withSpan("process-spotter3-event-stream", async (span: Span) => {
		// Include the operation on every stream-message metric so future streamed
		// upstream calls do not collapse into the same series.
		const upstreamOperation =
			UPSTREAM_OPERATION_NAMES.sendAgentConversationMessageStreaming;
		span.setAttribute("conversation_id", conversationId);
		let nTextMessagesParsed = 0;
		let nAnswerMessagesParsed = 0;
		let nFileMessagesParsed = 0;
		let nFileMessagesRecovered = 0;
		let nMessagesIgnored = 0;
		let spanHasError = false;
		// Files announced so far, by ts_file_id. Upstream can announce the same file twice.
		const announcedFileIds = new Set<string>();

		// The turn's files the stream did not announce, as messages in the stream's format.
		// Never throws: a failed lookup only means nothing more is announced.
		const recoverUnannouncedFiles = async (): Promise<
			(Message | RawMessage)[]
		> => {
			if (!includeFiles || !findUnannouncedFiles) {
				return [];
			}
			let files: Spotter3FileItem[];
			try {
				files = await withTimeout(
					findUnannouncedFiles(announcedFileIds),
					UNANNOUNCED_FILES_TIMEOUT_MS,
				);
			} catch (error) {
				console.warn(
					"Could not look up files the stream did not announce:",
					error,
				);
				return [];
			}
			const messages: (Message | RawMessage)[] = [];
			for (const file of files) {
				const tsFileId = file?.ts_file_id;
				if (!tsFileId || file.expired || announcedFileIds.has(tsFileId)) {
					continue;
				}
				announcedFileIds.add(tsFileId);
				nFileMessagesParsed++;
				nFileMessagesRecovered++;
				recordUpstreamStreamMessageMetric(
					recorder,
					upstreamOperation,
					"file",
					false,
				);
				const withId = { ...file, ts_file_id: tsFileId };
				messages.push(
					spotterResponseFormat === SpotterResponseFormat.RAW
						? // The one raw event mcp-server makes up: shaped like upstream's own
							// `file` event, and marked as recovered.
							{
								type: "file",
								recovered: true,
								metadata: { conv_id: conversationId },
								files: [
									withSpotter3FileIds(instanceUrl, conversationId, withId),
								],
							}
						: spotter3FileMessage(instanceUrl, conversationId, withId, false),
				);
			}
			return messages;
		};

		try {
			const decoder = new TextDecoder();
			let buffer = "";

			// Keep looping to read more content from the stream
			while (true) {
				const { done: isStreamDone, value } =
					await streamingResponseReader.read();

				// Decode the latest contents from the stream, and split by line. Leave the
				// last line in the buffer as it may be incomplete, so we'll check it on the
				// next loop. Once the stream is done, flush the decoder and process
				// everything left, since no more data is coming.
				buffer += isStreamDone
					? decoder.decode()
					: decoder.decode(value, { stream: true });
				const lines = buffer.split("\n");
				buffer = isStreamDone ? "" : lines.pop() || "";

				// Loop through the lines and parse them into messages to be stored
				const newMessages: (Message | RawMessage)[] = [];
				for (const line of lines) {
					// Ignore blank lines and heartbeats
					if (line === "" || line === ": heartbeat") {
						continue;
					}

					// Check for other unexpected line formats
					if (!line.startsWith("data: ")) {
						console.warn(
							"Unknown line in event stream, does not start with 'data:'",
							line,
						);
						continue;
					}

					// Trim the "data: " prefix, then parse the line
					let data: any[];
					try {
						data = JSON.parse(line.slice(6));
					} catch (error) {
						console.error("Failed to parse event stream line:", line, error);
						spanHasError = true;
						span.setStatus({
							code: SpanStatusCode.ERROR,
							message: `Failed to parse event stream line: ${line}`,
						});
						continue;
					}

					// Loop through the items in the line and convert to messages if applicable
					for (const item of data) {
						// For the raw format, we don't need to perform any post-processing, so
						// just add the messages directly. The exceptions are answer messages,
						// where we generate the answer_id field for convenience, and file
						// messages, where each file gets the file_id that get_file takes.
						if (spotterResponseFormat === SpotterResponseFormat.RAW) {
							recordUpstreamStreamMessageMetric(
								recorder,
								upstreamOperation,
								"raw_untyped",
								item.metadata?.type === "thinking",
							);
							if (item.type === "answer") {
								nAnswerMessagesParsed++;
								newMessages.push({
									...item,
									answer_id: buildAnswerId(conversationId, item),
								});
							} else if (
								item.type === "file" &&
								includeFiles &&
								Array.isArray(item.files)
							) {
								nFileMessagesParsed++;
								// Raw events pass through as sent, repeats included; the ids are
								// only noted so the end of the stream does not announce them again.
								newMessages.push({
									...item,
									files: item.files.map((file: Spotter3FileItem) => {
										if (!file?.ts_file_id) {
											return file;
										}
										announcedFileIds.add(file.ts_file_id);
										return withSpotter3FileIds(instanceUrl, conversationId, {
											...file,
											ts_file_id: file.ts_file_id,
										});
									}),
								});
							} else {
								nTextMessagesParsed++;
								newMessages.push({ ...item });
							}
							continue;
						}

						// For the simplified format, we perform some further processing
						if (item.type === "text") {
							// Ignore non-markdown text messages
							if (item.metadata?.format !== "markdown") {
								nMessagesIgnored++;
								continue;
							}

							nTextMessagesParsed++;
							recordUpstreamStreamMessageMetric(
								recorder,
								upstreamOperation,
								"text",
								item.metadata?.type === "thinking",
							);
							newMessages.push({
								is_thinking: item.metadata?.type === "thinking",
								type: "text",
								text: item.content,
							});
						} else if (item.type === "text-chunk") {
							// Ignore non-markdown text-chunk messages
							if (item.metadata?.format !== "markdown") {
								nMessagesIgnored++;
								continue;
							}

							nTextMessagesParsed++;
							recordUpstreamStreamMessageMetric(
								recorder,
								upstreamOperation,
								"text_chunk",
								item.metadata?.type === "thinking",
							);
							newMessages.push({
								is_thinking: item.metadata?.type === "thinking",
								type: "text_chunk",
								text: item.content,
							});
						} else if (item.type === "answer") {
							nAnswerMessagesParsed++;
							recordUpstreamStreamMessageMetric(
								recorder,
								upstreamOperation,
								"answer",
								item.metadata?.type === "thinking",
							);
							newMessages.push({
								is_thinking: item.metadata?.type === "thinking",
								type: "answer",
								answer_id: buildAnswerId(conversationId, item),
								answer_title: item.metadata?.title,
								answer_data_source_id: item.metadata?.worksheet_id,
								answer_query: item.metadata?.sage_query,
								// An answer without metadata has no session to embed
								...(!suppressIframes &&
									item.metadata && {
										iframe_url: buildAnswerIframeUrl(
											instanceUrl,
											item.metadata,
											{
												conversationId,
												messageId: item.id,
												createdAt: Date.now(),
											},
										),
									}),
							});
						} else if (item.type === "notification") {
							if (
								item.code !== "TOOL_CALL_NOTIFICATION" ||
								!item.metadata?.tool_title
							) {
								nMessagesIgnored++;
								continue;
							}

							nTextMessagesParsed++;
							recordUpstreamStreamMessageMetric(
								recorder,
								upstreamOperation,
								"step_notification",
								item.metadata?.type === "thinking",
							);
							newMessages.push({
								is_thinking: item.metadata?.type === "thinking",
								type: "step_notification",
								text: item.metadata.tool_title,
							});
						} else if (item.type === "file" && includeFiles) {
							const files: Spotter3FileItem[] = Array.isArray(item.files)
								? item.files
								: [];
							for (const file of files) {
								// No id, or a file this stream already announced.
								if (
									!file?.ts_file_id ||
									announcedFileIds.has(file.ts_file_id)
								) {
									nMessagesIgnored++;
									continue;
								}
								announcedFileIds.add(file.ts_file_id);
								nFileMessagesParsed++;
								recordUpstreamStreamMessageMetric(
									recorder,
									upstreamOperation,
									"file",
									item.metadata?.type === "thinking",
								);
								newMessages.push(
									spotter3FileMessage(
										instanceUrl,
										conversationId,
										{ ...file, ts_file_id: file.ts_file_id },
										item.metadata?.type === "thinking",
									),
								);
							}
						} else if (
							item.type === "ack" ||
							item.type === "search_datasets" ||
							item.type === "file" ||
							item.type === "conv_title"
						) {
							// We intentionally ignore the above events
							nMessagesIgnored++;
						} else if (item.type === "error") {
							console.error(
								"Error event in event stream:",
								JSON.stringify(item),
							);
							recordUpstreamStreamMessageMetric(
								recorder,
								upstreamOperation,
								"error",
								false,
							);
							spanHasError = true;
							span.setStatus({
								code: SpanStatusCode.ERROR,
								message: `Error event in event stream, error code: ${JSON.stringify(item)}`,
							});
							newMessages.push({
								is_thinking: false,
								type: "text",
								text: item.display_message || "Something went wrong",
							});
						} else {
							console.warn(
								"Unknown event in event stream:",
								JSON.stringify(item),
							);
							nMessagesIgnored++;
						}
					}
				}

				// Store any new messages. If the stream is done, also mark the conversation
				// as done and exit. Files the stream left out go in the same final batch,
				// since clients stop reading once the conversation is done.
				if (isStreamDone) {
					newMessages.push(...(await recoverUnannouncedFiles()));
					await appendStoredMessages(conversationId, newMessages, true);
					break;
				}
				if (newMessages.length > 0) {
					await appendStoredMessages(conversationId, newMessages);
				}
			}
		} catch (error) {
			console.error("Error while processing streaming response:", error);
			spanHasError = true;
			span.setStatus({
				code: SpanStatusCode.ERROR,
				message: error instanceof Error ? error.message : String(error),
			});
			await closeStreamOnFatalError(conversationId, appendStoredMessages);
		}

		span.setAttributes({
			spotter_response_format: spotterResponseFormat,
			total_messages_parsed:
				nTextMessagesParsed + nAnswerMessagesParsed + nFileMessagesParsed,
			total_text_messages_parsed: nTextMessagesParsed,
			total_answer_messages_parsed: nAnswerMessagesParsed,
			...(includeFiles && {
				total_file_messages_parsed: nFileMessagesParsed,
				total_file_messages_recovered: nFileMessagesRecovered,
			}),
			total_messages_ignored: nMessagesIgnored,
		});
		if (!spanHasError) {
			span.setStatus({
				code: SpanStatusCode.OK,
				message: "Streaming response concluded successfully",
			});
		}
	});
};

// The namespace ADK stores user-visible artifacts under.
const SPOTTERX_FILES_NAMESPACE = /^files\//;

// The file an event announces, if any. The marker rides an event with no
// content, so it is read from the raw event too. ADK keeps user-visible
// artifacts under `files/`; the download route takes the bare name.
function spotterXFileMarker(item: SpotterXStreamItem) {
	const fileRef =
		item?.result?.event?.custom_metadata?.ts_file_ref ??
		item?.result?.raw_event?.custom_metadata?.ts_file_ref;
	const fileName = fileRef?.filename?.replace(SPOTTERX_FILES_NAMESPACE, "");
	// shortcut: a nested name (files/reports/q3.csv) can't go in a file_id, so it is
	// not announced; handle it if SpotterX starts writing into subfolders.
	return { fileRef, fileName: isPathSegment(fileName) ? fileName : undefined };
}

// Parsed JSON contents from SpotterXFunctionResponse for an NLS answer
interface SpotterXNlsAnswerResponse {
	title?: string;
	session_id?: string;
	gen_no?: number;
	transaction_id?: string;
	generation_number?: number;
	worksheet_id?: string;
	sage_query?: string;
}

// A question from the ask_user_disambiguation tool. Options are usually plain strings, but
// can also be objects whose `value` is what an answer carries
interface SpotterXDisambiguationQuestion {
	text?: string;
	options?: (string | { value?: string })[];
	multi_select?: boolean;
	allow_free_text?: boolean;
}

interface SpotterXFunctionResponse {
	id?: string;
	name?: string;
	response?: {
		content?: {
			type?: string;
			annotations?: { name?: string };
			resource?: { text?: string };
		}[];
		// Present on ask_user_disambiguation responses
		status?: string;
		questions?: SpotterXDisambiguationQuestion[];
	};
}

// Tool which pauses the agent to ask the user one or more questions, and the status of its
// response while it waits for the user's input
const ASK_USER_DISAMBIGUATION_TOOL = "ask_user_disambiguation";
const AWAITING_USER_INPUT_STATUS = "awaiting_user_input";

// Subset of the ADK event fields we use. SpotterX serializes ADK events in snake_case
interface SpotterXEventPart {
	text?: string;
	thought?: boolean;
	function_call?: { id?: string; name?: string };
	function_response?: SpotterXFunctionResponse;
}

interface SpotterXEvent {
	partial?: boolean;
	content?: { parts?: SpotterXEventPart[] };
	error_code?: string;
	error_message?: string;
	custom_metadata?: {
		__ba_error?: { display_message?: string };
		// Marks where the agent presents a tool call's result (e.g. an answer) in its
		// final response
		ts_inline_tool_ref?: { function_call_id?: string };
		// Announces a file the agent produced this turn for the user to download.
		// `ref_id` identifies the file; `version` is the artifact revision.
		ts_file_ref?: { filename?: string; ref_id?: string; version?: number };
	};
}

// SpotterX wraps each ADK event in an envelope. `event` is absent on some events (e.g.
// title generation, end of agent), in which case only `raw_event` is present. `error`
// is a stream-level error (e.g. session busy), separate from agent errors on the event
interface SpotterXStreamItem {
	result?: {
		event?: SpotterXEvent;
		raw_event?: SpotterXEvent;
		error?: { code?: number; message?: string };
	};
}

/*
 * Answers are returned in a tool's response, as a resource item annotated `nls_answer`
 * whose text is the answer JSON. Returns the parsed answer, or undefined if the response
 * has none or parsing fails.
 */
function parseSpotterXNlsAnswer(
	functionResponse: SpotterXFunctionResponse,
): SpotterXNlsAnswerResponse | undefined {
	const nlsText = functionResponse.response?.content?.find(
		(item) =>
			item.type === "resource" &&
			item.annotations?.name === "nls_answer" &&
			item.resource?.text,
	)?.resource?.text;
	if (!nlsText) {
		return undefined;
	}
	try {
		return JSON.parse(nlsText);
	} catch (error) {
		console.error(
			"Failed to parse SpotterX NLS answer:",
			JSON.stringify(functionResponse),
			error,
		);
		return undefined;
	}
}

/*
 * Questions to the user are returned in the ask_user_disambiguation tool's response, while
 * it waits for the user's input. Returns a question message per question with text, or
 * undefined if the response is not a pending question or has no questions.
 */
function parseSpotterXQuestions(
	functionResponse: SpotterXFunctionResponse,
): QuestionMessage[] | undefined {
	if (
		functionResponse.name !== ASK_USER_DISAMBIGUATION_TOOL ||
		functionResponse.response?.status !== AWAITING_USER_INPUT_STATUS
	) {
		return undefined;
	}
	const questions = (functionResponse.response.questions ?? []).flatMap(
		(question): QuestionMessage[] =>
			question.text
				? [
						{
							is_thinking: false,
							type: "question",
							text: question.text,
							options: (question.options ?? []).flatMap((option) =>
								typeof option === "string"
									? [option]
									: option?.value
										? [option.value]
										: [],
							),
							multi_select: !!question.multi_select,
							allow_free_text: !!question.allow_free_text,
						},
					]
				: [],
	);
	return questions.length > 0 ? questions : undefined;
}

/*
 * Parses the event stream for a SpotterX conversation. Converts the stream into discrete
 * events, which are stored in the conversation storage server for later retrieval.
 */
export const processSpotterXEventStream = async (
	instanceUrl: string,
	spotterResponseFormat: SpotterResponseFormat,
	conversationId: string,
	streamingResponseReader: ReadableStreamDefaultReader,
	appendStoredMessages: (
		conversationId: string,
		messages: (Message | RawMessage)[],
		isDone?: boolean,
	) => Promise<void>,
	recorder?: MetricsRecorder,
	suppressIframes = false,
	// Announce files, as the Spotter 3 processor does.
	includeFiles = false,
) => {
	return await withSpan("process-spotterx-event-stream", async (span: Span) => {
		// Include the operation on every stream-message metric so future streamed
		// upstream calls do not collapse into the same series.
		const upstreamOperation =
			UPSTREAM_OPERATION_NAMES.sendAgentConversationMessageStreaming;
		span.setAttribute("conversation_id", conversationId);
		let nTextMessagesParsed = 0;
		let nAnswerMessagesParsed = 0;
		let nMessagesIgnored = 0;
		let spanHasError = false;

		// ADK streams text as partial chunks, then repeats the full text in a final
		// non-partial event. We keep just the partial chunks and ignore the final repeated text.
		// Thinking and final text are tracked separately, as a non-partial event can repeat
		// one and introduce the other.
		let sawPartialThinkingText = false;
		let sawPartialFinalText = false;
		// Keep track of thinking answers, because they can be reused as final response answers
		const seenThinkingAnswers = new Map<string, RawMessage>();
		// Keep track of tool call IDs we already sent a step notification for
		const seenToolCallIds = new Set<string>();
		// Keep track of files already announced: the marker can repeat in a turn
		const seenFileRefs = new Set<string>();
		let nFileMessagesParsed = 0;

		try {
			const decoder = new TextDecoder();
			let buffer = "";

			// Keep looping to read more content from the stream
			while (true) {
				const { done: isStreamDone, value } =
					await streamingResponseReader.read();

				// Decode the latest contents from the stream, and split by line. Leave the
				// last line in the buffer as it may be incomplete, so we'll check it on the
				// next loop. Once the stream is done, flush the decoder and process
				// everything left, since no more data is coming.
				buffer += isStreamDone
					? decoder.decode()
					: decoder.decode(value, { stream: true });
				const lines = buffer.split("\n");
				buffer = isStreamDone ? "" : lines.pop() || "";

				// Loop through the lines and parse them into messages to be stored
				const newMessages: (Message | RawMessage)[] = [];
				for (const line of lines) {
					// Ignore blank lines, comment lines, and id lines
					if (
						line.trim() === "" ||
						line.startsWith(":") ||
						line.startsWith("id:")
					) {
						continue;
					}

					// Check for other unexpected line formats
					if (!line.startsWith("data: ")) {
						console.warn(
							"Unknown line in event stream, does not start with 'data:'",
							line,
						);
						continue;
					}

					// Trim the "data: " prefix, then parse the line if it's non-empty
					const prefixTrimmedLine = line.slice(6);
					if (prefixTrimmedLine.trim() === "") {
						continue;
					}
					let item: SpotterXStreamItem;
					try {
						item = JSON.parse(prefixTrimmedLine);
					} catch (error) {
						console.error("Failed to parse event stream line:", line, error);
						spanHasError = true;
						span.setStatus({
							code: SpanStatusCode.ERROR,
							message: `Failed to parse event stream line: ${line}`,
						});
						continue;
					}

					// For the raw format, we don't need to perform any post-processing, so
					// just add the messages directly. The one exception is an event that
					// announces a file, which gets the file_id that get_file takes.
					if (spotterResponseFormat === SpotterResponseFormat.RAW) {
						// There could be multiple parts, we treat the whole thing as "thinking"
						// only if all parts are either non-text or have no thinking flag.
						const isThinking =
							!!item?.result?.event?.content?.parts?.length &&
							!item?.result?.event?.content?.parts.some(
								(part) => part.text && !part.thought,
							);
						recordUpstreamStreamMessageMetric(
							recorder,
							upstreamOperation,
							"raw_untyped",
							isThinking,
						);
						const { fileRef, fileName } = spotterXFileMarker(item);
						if (includeFiles && fileName) {
							nFileMessagesParsed++;
							newMessages.push({
								...item,
								file_id: buildFileId(
									conversationId,
									fileName,
									"spotterx",
									fileRef?.version,
								),
							});
						} else {
							nTextMessagesParsed++;
							newMessages.push({ ...item });
						}
						continue;
					}

					// For the simplified format, convert the ADK event into our message shapes

					// Handle errors: either a stream-level error or an agent error on the event
					const event = item?.result?.event ?? item?.result?.raw_event;
					if (
						item?.result?.error ||
						event?.error_code ||
						event?.error_message
					) {
						console.error("Error event in event stream:", JSON.stringify(item));
						recordUpstreamStreamMessageMetric(
							recorder,
							upstreamOperation,
							"error",
							false,
						);
						spanHasError = true;
						span.setStatus({
							code: SpanStatusCode.ERROR,
							message: `Error event in event stream: ${JSON.stringify(item)}`,
						});
						newMessages.push({
							is_thinking: false,
							type: "text",
							text:
								item?.result?.error?.message ||
								event?.error_message ||
								item?.result?.event?.custom_metadata?.__ba_error
									?.display_message ||
								item?.result?.raw_event?.custom_metadata?.__ba_error
									?.display_message ||
								"Something went wrong",
						});
						continue;
					}

					if (!event) {
						console.warn(
							"Unknown event in event stream:",
							JSON.stringify(item),
						);
						nMessagesIgnored++;
						continue;
					}

					// A file the agent produced.
					const { fileRef, fileName } = spotterXFileMarker(item);
					const fileKey = `${fileRef?.ref_id ?? fileName}@${fileRef?.version}`;
					const announcesFile =
						includeFiles && !!fileName && !seenFileRefs.has(fileKey);
					if (announcesFile) {
						seenFileRefs.add(fileKey);
						nFileMessagesParsed++;
						recordUpstreamStreamMessageMetric(
							recorder,
							upstreamOperation,
							"file",
							false,
						);
						newMessages.push({
							is_thinking: false,
							type: "file",
							file_id: buildFileId(
								conversationId,
								fileName,
								"spotterx",
								fileRef?.version,
							),
							file_name: fileName,
							file_type: fileExtension(fileName),
						});
					}

					// Answers in the final response are created by referencing an answer by ID
					// which was produced during thinking steps. In that scenario, look up the
					// referenced answer in the thinkingAnswers map and re-emit it as a final
					// response answer object.
					const inlineRef =
						item?.result?.event?.custom_metadata?.ts_inline_tool_ref ??
						item?.result?.raw_event?.custom_metadata?.ts_inline_tool_ref;
					const referencedAnswer =
						inlineRef?.function_call_id &&
						seenThinkingAnswers.get(inlineRef.function_call_id);
					if (referencedAnswer) {
						nAnswerMessagesParsed++;
						recordUpstreamStreamMessageMetric(
							recorder,
							upstreamOperation,
							"answer",
							false,
						);
						newMessages.push({ is_thinking: false, ...referencedAnswer });
					}

					// Ignore events with only state changes (title, end of agent, etc)
					const parts = event.content?.parts;
					if (!parts || parts.length === 0) {
						if (!referencedAnswer && !announcesFile) {
							nMessagesIgnored++;
						}
						continue;
					}

					// ADK streams text as partial chunks, then repeats the full text in a final
					// non-partial event. Ignore the full text repetition of text we already saw
					// in partial chunks to avoid duplicating output.
					const skipRepeatedThinkingText =
						!event.partial && sawPartialThinkingText;
					const skipRepeatedFinalText = !event.partial && sawPartialFinalText;
					if (!event.partial) {
						sawPartialThinkingText = false;
						sawPartialFinalText = false;
					}

					for (const part of parts) {
						// Tool calls. The same call can appear in several events (e.g. progress
						// updates reference it by ID), so send a step notification only the first
						// time we see a call ID with a name, and ignore the rest
						if (part.function_call) {
							// Questions to the user are sent as question messages once the tool
							// responds, so no step notification is needed for them
							if (part.function_call.name === ASK_USER_DISAMBIGUATION_TOOL) {
								nMessagesIgnored++;
								continue;
							}
							if (
								!part.function_call.id ||
								!part.function_call.name ||
								seenToolCallIds.has(part.function_call.id)
							) {
								nMessagesIgnored++;
								continue;
							}
							seenToolCallIds.add(part.function_call.id);
							nTextMessagesParsed++;
							recordUpstreamStreamMessageMetric(
								recorder,
								upstreamOperation,
								"step_notification",
								true,
							);
							newMessages.push({
								is_thinking: true,
								type: "step_notification",
								text: part.function_call.name,
							});
							continue;
						}

						// Tool responses. We care about questions to the user and answer
						// generation so check for those, but ignore the responses for any other
						// tool calls.
						if (part.function_response) {
							const questions = parseSpotterXQuestions(part.function_response);
							if (questions) {
								for (const question of questions) {
									nTextMessagesParsed++;
									recordUpstreamStreamMessageMetric(
										recorder,
										upstreamOperation,
										"question",
										false,
									);
									newMessages.push(question);
								}
								continue;
							}

							const callId = part.function_response.id;
							const nlsAnswer = parseSpotterXNlsAnswer(part.function_response);
							if (!callId || !nlsAnswer) {
								nMessagesIgnored++;
								continue;
							}
							const answer = {
								type: "answer",
								answer_id: buildAnswerId(conversationId, {
									metadata: nlsAnswer,
								}),
								answer_title: nlsAnswer.title,
								answer_data_source_id: nlsAnswer.worksheet_id,
								answer_query: nlsAnswer.sage_query,
								...(!suppressIframes && {
									iframe_url: buildAnswerIframeUrl(instanceUrl, nlsAnswer, {
										conversationId,
										createdAt: Date.now(),
									}),
								}),
							};
							seenThinkingAnswers.set(callId, answer);
							nAnswerMessagesParsed++;
							recordUpstreamStreamMessageMetric(
								recorder,
								upstreamOperation,
								"answer",
								true,
							);
							newMessages.push({ is_thinking: true, ...answer });
							continue;
						}

						// Text, either streamed as partial chunks or as a single final event
						if (part.text !== undefined) {
							const isThinking = part.thought === true;
							if (
								part.text === "" ||
								(isThinking ? skipRepeatedThinkingText : skipRepeatedFinalText)
							) {
								nMessagesIgnored++;
								continue;
							}
							if (event.partial && isThinking) {
								sawPartialThinkingText = true;
							} else if (event.partial) {
								sawPartialFinalText = true;
							}
							const type = event.partial ? "text_chunk" : "text";
							nTextMessagesParsed++;
							recordUpstreamStreamMessageMetric(
								recorder,
								upstreamOperation,
								type,
								isThinking,
							);
							newMessages.push({
								is_thinking: isThinking,
								type,
								text: part.text,
							});
							continue;
						}

						// Ignore anything else
						nMessagesIgnored++;
					}
				}

				// Store any new messages. If the stream is done, also mark the conversation
				// as done and exit.
				if (isStreamDone) {
					await appendStoredMessages(conversationId, newMessages, true);
					break;
				}
				if (newMessages.length > 0) {
					await appendStoredMessages(conversationId, newMessages);
				}
			}
		} catch (error) {
			console.error("Error while processing streaming response:", error);
			spanHasError = true;
			span.setStatus({
				code: SpanStatusCode.ERROR,
				message: error instanceof Error ? error.message : String(error),
			});
			await closeStreamOnFatalError(conversationId, appendStoredMessages);
		}

		span.setAttributes({
			spotter_response_format: spotterResponseFormat,
			total_messages_parsed:
				nTextMessagesParsed + nAnswerMessagesParsed + nFileMessagesParsed,
			total_text_messages_parsed: nTextMessagesParsed,
			total_answer_messages_parsed: nAnswerMessagesParsed,
			...(includeFiles && {
				total_file_messages_parsed: nFileMessagesParsed,
			}),
			total_messages_ignored: nMessagesIgnored,
		});
		if (!spanHasError) {
			span.setStatus({
				code: SpanStatusCode.OK,
				message: "Streaming response concluded successfully",
			});
		}
	});
};
