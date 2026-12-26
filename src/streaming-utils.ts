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

/*
 * Build the embeddable URL for an answer. The hash carries the answer's session ids, which
 * expire 8 hours after the answer is created. The `tsmcp*` params let the Visual Embed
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
	// Query params (before the hash)
	const queryParams = new URLSearchParams({
		tsmcp: "true",
		tsmcpConvId: answerReloadMetadata.conversationId,
	});
	if (answerReloadMetadata.messageId) {
		queryParams.set("tsmcpMessageId", answerReloadMetadata.messageId);
	}
	queryParams.set("tsmcpCreatedAt", String(answerReloadMetadata.createdAt));

	// Hash params (after the hash, at the end of the URL)
	const hashParams = new URLSearchParams(queryParams);
	hashParams.set("sessionId", String(shortLivedAnswerMetadata.session_id));
	hashParams.set("genNo", String(shortLivedAnswerMetadata.gen_no));
	hashParams.set(
		"acSessionId",
		String(shortLivedAnswerMetadata.transaction_id),
	);
	hashParams.set("acGenNo", String(shortLivedAnswerMetadata.generation_number));

	// All params should be read from after the hash. The pre-hash params are copies kept only for
	// backwards compatibility, and will be removed in the future.
	return `${instanceUrl}/?${queryParams}#/embed/conv-assist-answer?${hashParams}`;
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
) => {
	return await withSpan("process-spotter3-event-stream", async (span: Span) => {
		// Include the operation on every stream-message metric so future streamed
		// upstream calls do not collapse into the same series.
		const upstreamOperation =
			UPSTREAM_OPERATION_NAMES.sendAgentConversationMessageStreaming;
		span.setAttribute("conversation_id", conversationId);
		let nTextMessagesParsed = 0;
		let nAnswerMessagesParsed = 0;
		// Data source id -> name, for ThoughtSpot versions whose answers carry no name
		const dataSourceNames = new Map<string, string>();
		let nMessagesIgnored = 0;
		let spanHasError = false;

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
						// just add the messages directly. The one exception is for answer
						// messages, where we generate the answer_id field for convenience.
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
								answer_data_source_name:
									item.metadata?.worksheet_name ??
									dataSourceNames.get(item.metadata?.worksheet_id),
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
						} else if (item.type === "search_datasets") {
							for (const ds of item.metadata?.data_sources ?? []) {
								if (ds?.worksheet_id && ds?.worksheet_name) {
									dataSourceNames.set(ds.worksheet_id, ds.worksheet_name);
								}
							}
							nMessagesIgnored++;
						} else if (
							item.type === "ack" ||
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
			total_messages_parsed: nTextMessagesParsed + nAnswerMessagesParsed,
			total_text_messages_parsed: nTextMessagesParsed,
			total_answer_messages_parsed: nAnswerMessagesParsed,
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

// Parsed JSON contents from SpotterXFunctionResponse for an NLS answer
interface SpotterXNlsAnswerResponse {
	title?: string;
	session_id?: string;
	gen_no?: number;
	transaction_id?: string;
	generation_number?: number;
	worksheet_id?: string;
	// Null when unknown; older ThoughtSpot versions leave it out
	worksheet_name?: string | null;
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
	// `title` is the display name of the tool, and may be absent
	function_call?: { id?: string; name?: string; title?: string };
	function_response?: SpotterXFunctionResponse;
}

interface SpotterXEvent {
	partial?: boolean;
	content?: { parts?: SpotterXEventPart[] };
	error_code?: string;
	error_message?: string;
	// Agent state changes. `worksheet_names` maps data source id -> name
	actions?: { state_delta?: { worksheet_names?: Record<string, string> } };
	custom_metadata?: {
		__ba_error?: { display_message?: string };
		// Marks where the agent presents a tool call's result (e.g. an answer) in its
		// final response
		ts_inline_tool_ref?: { function_call_id?: string };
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

// Record data source names from the agent state, which SpotterX updates as it
// searches data sources.
function collectSpotterXDataSourceNames(
	item: SpotterXStreamItem,
	names: Map<string, string>,
): void {
	const event = item?.result?.event ?? item?.result?.raw_event;
	const worksheetNames =
		event?.actions?.state_delta?.worksheet_names ??
		item?.result?.raw_event?.actions?.state_delta?.worksheet_names;
	for (const [id, name] of Object.entries(worksheetNames ?? {})) {
		if (typeof name === "string" && name) {
			names.set(id, name);
		}
	}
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
		// Data source id -> name, from the agent's state as it searches data sources
		const dataSourceNames = new Map<string, string>();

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
					// just add the messages directly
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
						nTextMessagesParsed++;
						newMessages.push({ ...item });
						continue;
					}

					// For the simplified format, convert the ADK event into our message shapes

					collectSpotterXDataSourceNames(item, dataSourceNames);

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
						if (!referencedAnswer) {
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
						// time we see a call ID with a title or name, and ignore the rest
						if (part.function_call) {
							// Questions to the user are sent as question messages once the tool
							// responds, so no step notification is needed for them
							if (part.function_call.name === ASK_USER_DISAMBIGUATION_TOOL) {
								nMessagesIgnored++;
								continue;
							}
							if (
								!part.function_call.id ||
								!(part.function_call.title || part.function_call.name) ||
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
								text: part.function_call.title || part.function_call.name,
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
								answer_data_source_name:
									nlsAnswer.worksheet_name ??
									dataSourceNames.get(nlsAnswer.worksheet_id ?? ""),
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
			total_messages_parsed: nTextMessagesParsed + nAnswerMessagesParsed,
			total_text_messages_parsed: nTextMessagesParsed,
			total_answer_messages_parsed: nAnswerMessagesParsed,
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
