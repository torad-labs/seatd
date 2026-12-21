import { cliFrameKeyOf } from "../pipe/pipe-protocol-corpus.policy.ts";
import type { AcpAnswer, JsonRecord, JsonValue } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";
import { isWorkNoticeUpdate } from "./acp-notifications.policy.ts";
import { isStoppedResult } from "./acp-stop-reason.policy.ts";
import { UNREAD_NOTICE } from "./acp-wakeup.service.ts";

/*
 * What happened in one session-model run, in the order it happened: what Desktop sent, every line the translator
 * wrote Desktop, every prompt each launch of `agy` was given and how it ended, what `agy` asked and said and how the
 * translator answered it. The invariants are checked over this log alone, so a hand-built log tests the checker
 * without the translator.
 */

/** How `agy` ended a prompt: done, stopped as cancelled, refused, or by its connection ending. */
type PromptEnding = "done" | "cancelled" | "refused" | "ended";

type TraceEvent =
  /**
   * Desktop sent a control request; `servedAt`, for a change the session serves from its place in the queue, is how
   * many events the trace held when it began serving it, as the session's log says (`SERVED_LOG`).
   */
  | { readonly kind: "control"; readonly id: string; readonly request: JsonRecord; servedAt?: number }
  /**
   * Desktop sent a message, which a prompt carries as the text `message <uuid>`, at its default priority or "later",
   * which waits for the running turn's end.
   */
  | { readonly kind: "user"; readonly uuid: string; readonly priority?: "later" | undefined }
  /** Desktop answered a question card. */
  | { readonly kind: "card_answer"; readonly id: string }
  | { readonly kind: "input_closed" }
  /** The run's operations are over: what follows is the session finishing its work and closing. */
  | { readonly kind: "ops_end" }
  /** A line the translator wrote Desktop. */
  | { readonly kind: "frame"; readonly line: JsonRecord }
  /**
   * Launch `launch` of `agy` was given prompt number `prompt`, carrying Desktop's message `message`, if any, and after
   * it the messages `joined`, when the one prompt gives several.
   */
  | {
      readonly kind: "prompt";
      readonly launch: number;
      readonly prompt: number;
      readonly message: string | undefined;
      readonly joined?: readonly string[] | undefined;
    }
  /**
   * Prompt `prompt` ended as `ending`. `isAtDoor` when `agy` turned it away at the door, saying it never took it: a
   * refusal with that message, not a prompt it took and failed with another error.
   */
  | {
      readonly kind: "prompt_end";
      readonly prompt: number;
      readonly ending: PromptEnding;
      readonly isAtDoor?: true | undefined;
    }
  /** `agy`'s transcript shows it read prompt number `prompt`, in a step it cut short (`isCut`) or whole. */
  | { readonly kind: "read"; readonly launch: number; readonly prompt: number; readonly isCut: boolean }
  /** `agy` sent a request. */
  | { readonly kind: "ask"; readonly launch: number; readonly id: number; readonly method: string }
  /**
   * The translator answered a request of `agy`, on that launch's connection: `answers` is the method whose response
   * type the answer's body is, none for a refusal or a body no request type names (`_acp-model-questions.ts`).
   */
  | {
      readonly kind: "reply";
      readonly launch: number;
      readonly id: JsonValue;
      readonly answers: string | undefined;
    }
  /** `agy` sent a `session/update` of this kind. */
  | { readonly kind: "update"; readonly launch: number; readonly update: string }
  /** `agy` streamed this text, as an agent message or thought chunk. */
  | { readonly kind: "said"; readonly launch: number; readonly text: string }
  /** `agy` was asked to set `option` (`model` or `thought_level`) to `value`, and took it or refused in these words. */
  | {
      readonly kind: "config";
      readonly launch: number;
      readonly option: string;
      readonly value: string;
      readonly refusal: string | undefined;
    }
  /** `agy` was asked to set its mode to `mode`. */
  | { readonly kind: "mode_set"; readonly launch: number; readonly mode: string }
  /** `agy` exited on its own. */
  | { readonly kind: "exited"; readonly launch: number }
  /** `agy` holds its answer to the session's open, as a slow open does, and later gives it. */
  | { readonly kind: "open_held"; readonly launch: number }
  | { readonly kind: "open_released"; readonly launch: number }
  /** `agy` answered the session's open (`session/new` or `session/resume`): what the open asks next is the open's. */
  | { readonly kind: "opened"; readonly launch: number }
  /**
   * The session closed this launch's connection. `unread` are the requests `agy` wrote that the session had not read
   * yet, each by its id and method: it reads them only once the connection is closed, so no answer reaches `agy`.
   */
  | { readonly kind: "closed"; readonly launch: number; readonly unread?: readonly [JsonValue, string][] }
  /**
   * A message's UserPromptSubmit hooks began deciding whether it may run, or finished. The generated model runs no
   * hooks and records none; a hand-built trace states them for the Send now check.
   */
  | { readonly kind: "hooks"; readonly uuid: string; readonly isDeciding: boolean }
  /** The translator sent launch `launch` of `agy` a `session/cancel` while it ran a prompt. */
  | { readonly kind: "cancel"; readonly launch: number }
  /** The session tried to start `agy`, and it could not start. */
  | { readonly kind: "start_failed" }
  /** The session's promise settled; `failure` when it rejected. */
  | { readonly kind: "settled"; readonly failure: string | undefined };

type Trace = readonly TraceEvent[];

function endingOf(answer: AcpAnswer): PromptEnding {
  if (answer.kind === "result") {
    if (answer.result.stopReason === "cancelled") {
      return "cancelled";
    }
    return "done";
  }
  return answer.kind;
}

/** The words of Desktop's message `uuid`, which the prompt carrying it ends with. */
function messageText(uuid: string): string {
  return `message ${uuid}`;
}

const MESSAGE_TEXT = /^message (?<uuid>user-\d+)$/v;

/**
 * The Desktop messages a `session/prompt` carries, in order: each is a block of the message's own text, after any the
 * translator puts first.
 */
function messagesOfPrompt(params: JsonRecord): readonly string[] {
  return arrayField(params, "prompt")
    .filter(isJsonRecord)
    .flatMap((block) => MESSAGE_TEXT.exec(stringField(block, "text") ?? "")?.groups?.uuid ?? []);
}

/** A `prompt` event's message and the messages joined to it in the one prompt. */
function promptMessagesOf(params: JsonRecord): {
  readonly message: string | undefined;
  readonly joined?: string[];
} {
  const [message, ...joined] = messagesOfPrompt(params);
  if (joined.length === 0) {
    return { message };
  }
  return { message, joined };
}

function framesOf(trace: Trace): readonly JsonRecord[] {
  const frames: JsonRecord[] = [];
  for (const event of trace) {
    if (event.kind === "frame") {
      frames.push(event.line);
    }
  }
  return frames;
}

function typeOf(line: JsonRecord): string | undefined {
  return stringField(line, "type");
}

/** A Desktop-bound line's contract key: `control_request:<subtype>` for a request, else the contract's frame key. */
function frameKeyOf(line: JsonRecord): string {
  if (typeOf(line) === "control_request") {
    return `control_request:${stringField(recordField(line, "request"), "subtype") ?? "?"}`;
  }
  return cliFrameKeyOf(line) ?? "?";
}

/** The id of the Desktop request a `control_response` frame answers. */
function answeredIdOf(line: JsonRecord): string | undefined {
  if (typeOf(line) !== "control_response") {
    return undefined;
  }
  return stringField(recordField(line, "response"), "request_id");
}

/** The message an echo shows Desktop as taken in: the `isReplay` user line. */
function echoedOf(line: JsonRecord): string | undefined {
  if (line.type !== "user" || line.isReplay !== true) {
    return undefined;
  }
  return stringField(line, "uuid");
}

/** The message a withdrawal answer says Desktop withdrew. */
function withdrawnOf(line: JsonRecord): string | undefined {
  const body = recordField(recordField(line, "response"), "response");
  if (typeOf(line) !== "control_response" || body?.cancelled !== true) {
    return undefined;
  }
  return stringField(body, "message_uuid");
}

/**
 * A `result` frame's `user_message_uuid` (a Desktop message's, `null` for a turn `agy` began itself), whether it is an
 * error, and whether it says the turn was stopped, as `stoppedResultFieldsOf` ends one.
 */
function resultOf(
  line: JsonRecord,
): { readonly uuid: string | null; readonly isError: boolean; readonly isStopped: boolean } | undefined {
  if (typeOf(line) !== "result") {
    return undefined;
  }
  return {
    uuid: stringField(line, "user_message_uuid") ?? null,
    isError: line.is_error === true,
    isStopped: isStoppedResult(line),
  };
}

/** Frame types that are always `agy`'s own work in a turn. */
const WORK_TYPES: ReadonlySet<string> = new Set([
  "assistant",
  "stream_event",
  "tool_progress",
  "tool_use_summary",
]);

/** Outbound `control_request` subtypes that carry `agy`'s own work (questions, dialogs, MCP tool calls). */
const AGENT_WORK_CONTROLS: ReadonlySet<string> = new Set([
  "can_use_tool",
  "elicitation",
  "request_user_dialog",
  "mcp_message",
]);

/**
 * Whether Desktop shows this frame as `agy`'s work: what `agy` wrote or drew, a tool's card, progress, summary or
 * result, a question or MCP call for the person, an agent-originated plan or notice (`system/informational` at level
 * `notice`, excluding the translator's own `UNREAD_NOTICE`), or a task it started. The translator's own frames (the
 * turn's state, the echo of a message, answers to Desktop's requests, translator warnings or control requests such as
 * token refreshes, the result) are not.
 */
function isAgentWorkFrame(line: JsonRecord, noticeOrigin?: string): boolean {
  const type = typeOf(line) ?? "";
  if (WORK_TYPES.has(type)) {
    return true;
  }
  if (type === "control_request") {
    return AGENT_WORK_CONTROLS.has(stringField(recordField(line, "request"), "subtype") ?? "");
  }
  if (type === "system") {
    const subtype = stringField(line, "subtype");
    if (subtype?.startsWith("task_") === true) {
      return true;
    }
    const isAgentNotice = noticeOrigin === undefined || isWorkNoticeUpdate(noticeOrigin);
    return (
      subtype === "informational" &&
      stringField(line, "level") === "notice" &&
      stringField(line, "content") !== UNREAD_NOTICE &&
      isAgentNotice
    );
  }
  const content = arrayField(recordField(line, "message"), "content").filter(isJsonRecord);
  return type === "user" && content.some((block) => block.type === "tool_result");
}

/** The text a `content_block_delta` stream event draws, message or thinking. */
function drawnTextOf(line: JsonRecord): string | undefined {
  const event = recordField(line, "event");
  if (typeOf(line) !== "stream_event" || stringField(event, "type") !== "content_block_delta") {
    return undefined;
  }
  const delta = recordField(event, "delta");
  return stringField(delta, "text") ?? stringField(delta, "thinking");
}

/** The card id of a question card the translator sent Desktop. */
function cardIdOf(line: JsonRecord): string | undefined {
  const isCard =
    typeOf(line) === "control_request" &&
    stringField(recordField(line, "request"), "subtype") === "can_use_tool";
  if (!isCard) {
    return undefined;
  }
  return stringField(line, "request_id");
}

function cancelledCardOf(line: JsonRecord): string | undefined {
  if (typeOf(line) !== "control_cancel_request") {
    return undefined;
  }
  return stringField(line, "request_id");
}

/**
 * Whether `agy` on `read.launch` had been given a prompt whose text is the read's (`carriedOf`): the same messages for
 * a whole read, the same first one for a cut read of its own prompt. The translator tells an `agy`'s own read only by
 * the text of a prompt it gave that `agy` (`isAgyWatched`), so a read of a lost `agy`'s copy is one too when this one
 * was given that very text again, even cut short; a cut read that only opens like it fits the copy as well, and the
 * translator does not take it as this `agy`'s own (`isCompetingLostStep`).
 */
function isOwnRead(
  read: { readonly launch: number; readonly prompt: number; readonly isCut: boolean },
  launchOf: ReadonlyMap<number, number>,
  carriedOf: (prompt: number) => readonly (string | undefined)[],
): boolean {
  const text = carriedOf(read.prompt);
  const isSameText = (given: readonly (string | undefined)[]): boolean => {
    if (read.isCut && launchOf.get(read.prompt) === read.launch) {
      return given[0] === text[0];
    }
    return given.length === text.length && given.every((message, at) => message === text[at]);
  };
  return (
    text[0] !== undefined &&
    [...launchOf].some(([prompt, launch]) => launch === read.launch && isSameText(carriedOf(prompt)))
  );
}

/** The last prompt that carried each Desktop message, over the whole run. */
function lastPromptsOf(trace: Trace): ReadonlyMap<string, number> {
  const last = new Map<string, number>();
  for (const event of trace) {
    if (event.kind === "prompt" && event.message !== undefined) {
      last.set(event.message, event.prompt);
    }
  }
  return last;
}

export type { PromptEnding, Trace, TraceEvent };
export {
  answeredIdOf,
  cancelledCardOf,
  cardIdOf,
  drawnTextOf,
  echoedOf,
  endingOf,
  frameKeyOf,
  framesOf,
  isAgentWorkFrame,
  isOwnRead,
  lastPromptsOf,
  messageText,
  promptMessagesOf,
  resultOf,
  typeOf,
  withdrawnOf,
};
