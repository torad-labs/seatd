import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";

/*
 * How Claude Desktop reads the frames the product check judges (`acp-stop-product.integration.test.ts`). This is the
 * one place that knows the wording of an answer to `stop_task` and the statuses a task row ends with, so a change in
 * what the product says is aligned here and no scenario is rewritten for it.
 *
 * A reply to `stop_task` is read as one of four things a person can be told: the task has ended by this Stop
 * (`stopped`); the stop was made and the task's end has not been seen yet, so it will be reported when it is
 * (`requested`); there is no such running task (`gone`); or nothing was done to the task, with the reason
 * (`refused`). Desktop ends the row the moment a Stop is answered with success and reads nothing else of the answer
 * (Desktop 19.9903.1), so every success reads `stopped`, whatever its message says: "made, not yet ended" can be
 * told only as an error, and an error is plain when it carries no code (`isPlainError`), which Desktop takes for
 * "try again", not for "Stop is not supported here".
 *
 * The wording is the Stop core's own (`acp-session-stop.service.ts`), one line an outcome:
 * - success, sent only once every process of the command was seen to have ended: `stopped`;
 * - "…was sent SIGTERM and has not exited yet, so it stays listed until it ends…" (pending), and of a subagent
 *   "…cancellation was requested and agy has not confirmed its end yet…": `requested`;
 * - "…the command is no longer running" (none, verified absent) and "no running task …": `gone`;
 * - "…could not verify which processes are this command's, so nothing was stopped" (unverified): `refused`, and
 *   `isUnverified` tells it from the other refusals ("could not identify this command's launch", "more than one
 *   command could belong to this task").
 *
 * A task whose state the product cannot prove is told so in words (`isUnresolvedWord`): it is shown neither as done
 * nor as stopped, and a frame that says so claims no end, whatever status carries it.
 */

type StopReply =
  | { readonly kind: "stopped" }
  | { readonly kind: "requested"; readonly said: string }
  | { readonly kind: "gone"; readonly said: string }
  | { readonly kind: "refused"; readonly said: string };

/** An answer that says the stop was made and the end is still to come, not that it has happened. */
const REQUESTED =
  /requested|pending|signal+ed|sent SIG[A-Z]+|(?:not|n't) (?:yet )?(?:exited|ended|stopped|confirmed)|still running/iu;
/** A refusal that says which processes are the command's could not be verified, so that none was touched. */
const UNVERIFIED = /could not (?:be )?verif|cannot (?:be )?verif|not (?:be )?verified|unverified/iu;
/** A refusal that says nothing by that name is running. */
const GONE = /no running task|no longer running|not running|already (?:ended|finished|stopped)/iu;
/** A refusal that says no stop was made at all, whatever else it mentions. */
const NOTHING_DONE = /nothing was stopped|was not stopped|no direct cancel|could not send/iu;
/** The statuses that tell Desktop a row's work is over. */
const END_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "stopped", "killed"]);
/** The statuses that show a row as done or stopped: a task whose state is not known is shown as neither. */
const OVER_STATUSES: ReadonlySet<string> = new Set(["completed", "stopped", "killed"]);
/** Words that tell a person a task's state is not known, so that nothing is claimed of its end. */
const UNRESOLVED = new RegExp(
  [
    "unresolved",
    "unknown",
    "not known",
    "unaccounted",
    "unverified",
    "lost track",
    "(?:may|might|could) still be running",
    "(?:could not|cannot|can't|was not|is not) (?:be )?(?:confirmed|proven|verified|reconciled|identified)",
  ].join("|"),
  "iu",
);

function replyTo(frames: readonly JsonRecord[], requestId: string): JsonRecord | undefined {
  return frames.find(
    (frame) =>
      frame.type === "control_response" &&
      stringField(recordField(frame, "response"), "request_id") === requestId,
  );
}

/** What Desktop is told by the answer to a `stop_task`. */
function stopReplyOf(reply: JsonRecord): StopReply {
  const response = recordField(reply, "response");
  if (stringField(response, "subtype") !== "success") {
    const said = stringField(response, "error") ?? "";
    if (GONE.test(said)) {
      return { kind: "gone", said };
    }
    if (REQUESTED.test(said) && !NOTHING_DONE.test(said)) {
      return { kind: "requested", said };
    }
    return { kind: "refused", said };
  }
  return { kind: "stopped" };
}

/**
 * How a row's one end reads after this reply to its Stop: its own end when the Stop found the command already
 * over, and stopped when the Stop was made on it, whatever it then exited with.
 */
function endAfter(reply: StopReply, own: string): string {
  if (reply.kind === "gone") {
    return own;
  }
  return "stopped";
}

/** Whether Desktop's control request was answered with leave, not with an error. */
function isSuccess(reply: JsonRecord | undefined): boolean {
  return stringField(recordField(reply, "response"), "subtype") === "success";
}

/** Whether the answer is an error with no code: one Desktop reads as "not now", not as "never for this kind". */
function isPlainError(reply: JsonRecord | undefined): boolean {
  const response = recordField(reply, "response");
  return stringField(response, "subtype") === "error" && response?.error_code === undefined;
}

/** Why nothing was done to the task, when the reply says so; nothing, when the Stop was made. */
function refusalIn(reply: StopReply): string {
  if (reply.kind === "refused") {
    return reply.said;
  }
  return "";
}

/** Whether the reply refuses the Stop because the command's processes could not be verified. */
function isUnverified(reply: StopReply): boolean {
  return reply.kind === "refused" && UNVERIFIED.test(reply.said);
}

/** What the reply says when no Stop was made, for want of leave or of a task; nothing, when the Stop was made. */
function unmadeIn(reply: StopReply): string {
  if (reply.kind === "refused" || reply.kind === "gone") {
    return reply.said;
  }
  return "";
}

function isSystem(frame: JsonRecord, subtype: string): boolean {
  return frame.type === "system" && frame.subtype === subtype;
}

/** The rows Desktop was shown for a tool use (`agy`'s call id, or the task `agy` made of a call), oldest first. */
function rowsOf(frames: readonly JsonRecord[], toolUseId: string): readonly string[] {
  return frames
    .filter((frame) => isSystem(frame, "task_started") && frame.tool_use_id === toolUseId)
    .flatMap((frame) => stringField(frame, "task_id") ?? []);
}

/** Whether Desktop was ever shown the row `rowId`. */
function isRowShown(frames: readonly JsonRecord[], rowId: string): boolean {
  return frames.some((frame) => isSystem(frame, "task_started") && frame.task_id === rowId);
}

/** Desktop's question to the person of the given kind (`can_use_tool` for a permission), when it was asked. */
function questionIn(frames: readonly JsonRecord[], subtype: string): JsonRecord | undefined {
  return frames.findLast(
    (frame) => frame.type === "control_request" && recordField(frame, "request")?.subtype === subtype,
  );
}

/** Whether the frame tells Desktop that the row `rowId` is over, and how. */
function isEndOf(frame: JsonRecord, rowId: string): boolean {
  return (
    isSystem(frame, "task_notification") &&
    frame.task_id === rowId &&
    END_STATUSES.has(stringField(frame, "status") ?? "")
  );
}

/** The frames that tell Desktop one of `rows` is over, in order. */
function endFramesOf(frames: readonly JsonRecord[], rows: readonly string[]): readonly JsonRecord[] {
  return frames.filter((frame) => rows.some((row) => isEndOf(frame, row)));
}

/** How each end Desktop was told from frame `from` on for any of `rows` reads, in order. */
function endsFrom(
  frames: readonly JsonRecord[],
  told: { readonly from: number; readonly rows: readonly string[] },
): readonly string[] {
  return endFramesOf(frames.slice(told.from), told.rows).map((frame) => stringField(frame, "status") ?? "");
}

/** Whether the frame says in words that a task's state is not known, without showing it as done or stopped. */
function isUnresolvedWord(frame: JsonRecord): boolean {
  const isShownOver =
    isSystem(frame, "task_notification") && OVER_STATUSES.has(stringField(frame, "status") ?? "");
  return !isShownOver && UNRESOLVED.test(JSON.stringify(frame));
}

/** The frames from `from` on that name one of `names` (a task or a row of it) and say its state is not known. */
function unresolvedWordsOf(
  frames: readonly JsonRecord[],
  told: { readonly from: number; readonly names: readonly string[] },
): readonly JsonRecord[] {
  return frames
    .slice(told.from)
    .filter(isUnresolvedWord)
    .filter((frame) => told.names.some((name) => JSON.stringify(frame).includes(name)));
}

/** How each end Desktop was told of for `rowId` reads, in order: a row is told its end exactly once. */
function endsOf(frames: readonly JsonRecord[], rowId: string): readonly string[] {
  return frames.filter((frame) => isEndOf(frame, rowId)).map((frame) => stringField(frame, "status") ?? "");
}

/** The background rows of Desktop's latest list, or none when it was never sent one. */
function listedRowsOf(frames: readonly JsonRecord[]): readonly string[] {
  const latest = frames.findLast((frame) => isSystem(frame, "background_tasks_changed"));
  return arrayField(latest, "tasks")
    .filter(isJsonRecord)
    .flatMap((task) => stringField(task, "task_id") ?? []);
}

/** The rows of each list of background rows Desktop was sent from frame `from` on, a list a frame, in order. */
function listsFrom(frames: readonly JsonRecord[], from: number): readonly (readonly string[])[] {
  return frames
    .slice(from)
    .filter((frame) => isSystem(frame, "background_tasks_changed"))
    .map((frame) =>
      arrayField(frame, "tasks")
        .filter(isJsonRecord)
        .flatMap((task) => stringField(task, "task_id") ?? []),
    );
}

/** How many turns Desktop was told have ended. */
function resultsIn(frames: readonly JsonRecord[]): number {
  return frames.filter((frame) => frame.type === "result").length;
}

export type { StopReply };
export {
  endAfter,
  endFramesOf,
  endsFrom,
  endsOf,
  isEndOf,
  isPlainError,
  isRowShown,
  isSuccess,
  isUnresolvedWord,
  isUnverified,
  listedRowsOf,
  listsFrom,
  questionIn,
  refusalIn,
  replyTo,
  resultsIn,
  rowsOf,
  stopReplyOf,
  unmadeIn,
  unresolvedWordsOf,
};
