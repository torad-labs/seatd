import { rowsShownOf } from "./_acp-task-rows.ts";
import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";

/*
 * How Claude Desktop reads the frames the product check judges (`acp-stop-product.integration.test.ts`). This is the
 * one place that knows the wording of an answer to `stop_task` and the statuses a task row ends with, so a change in
 * what the product says is aligned here and no scenario is rewritten for it.
 *
 * A Stop is read as one of four things: the task has ended by it (`stopped`); it was made and the task's end has not
 * been seen yet, so it will be reported when it is (`requested`); there is no such running task (`gone`); or nothing
 * was done to the task (`refused`). Desktop's reply is success for all four, so they are read from the outcome the
 * translator logged with it, one word each (`acp-session-stop.policy.ts`). Desktop ends the row the moment a Stop is
 * answered with success and reads nothing else of the answer (Desktop 19.9903.1), so the row of a task that still
 * runs is listed again at once: whether it is, `runningRowFaults` asks (`_acp-stop-claims.ts`). The product check
 * closes a question a Stop asks with no choice, so the outcome is what the Stop itself found.
 *
 * A task whose state the product cannot prove is told so in words (`isUnresolvedWord`): it is shown neither as done
 * nor as stopped, and a frame that says so claims no end, whatever status carries it.
 */

interface StopReply {
  readonly kind: "stopped" | "requested" | "gone" | "refused";
  /** The outcome logged with the answer. */
  readonly said: string;
}

/** The outcomes that are not a refusal, by what they are. */
const KINDS: ReadonlyMap<string, StopReply["kind"]> = new Map([
  ["stopped", "stopped"],
  ["pending", "requested"],
  ["waiting", "requested"],
  ["asked", "requested"],
  ["interrupted", "requested"],
  ["none", "gone"],
  ["gone", "gone"],
  ["not_found", "gone"],
]);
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

/** What a Stop came to, by the outcome logged with its answer. */
function stopReplyOf(outcome: string): StopReply {
  return { kind: KINDS.get(outcome) ?? "refused", said: outcome };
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

/** Why nothing was done to the task; nothing, when the Stop was made. */
function refusalIn(reply: StopReply): string {
  if (reply.kind === "refused") {
    return reply.said;
  }
  return "";
}

/** Whether nothing was done because the command's processes could not be verified. */
function isUnverified(reply: StopReply): boolean {
  return reply.said === "unverified";
}

/** What is said when no Stop was made, for want of leave or of a task; nothing, when the Stop was made. */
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
  return rowsShownOf(frames, toolUseId);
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

/** What a row is told when its command no longer runs and nobody reported how it ended. */
const GONE = "No longer running; its outcome was not reported.";

/** How often the row `rowId` was told that it no longer runs, its outcome unreported. */
function toldGone(frames: readonly JsonRecord[], rowId: string): number {
  return frames.filter(
    (frame) => frame.subtype === "task_progress" && frame.task_id === rowId && frame.summary === GONE,
  ).length;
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
  return listsFrom(frames, 0).at(-1) ?? [];
}

/** The background rows of the list Desktop was sent right after the answer to `requestId`, if it was sent one. */
function listedAfter(frames: readonly JsonRecord[], requestId: string): readonly string[] | undefined {
  const answeredAt = frames.findIndex((frame) => replyTo([frame], requestId) !== undefined);
  if (answeredAt === -1) {
    return undefined;
  }
  return listsFrom(frames.slice(answeredAt + 1, answeredAt + 2), 0).at(0);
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
  isRowShown,
  isSuccess,
  isUnresolvedWord,
  isUnverified,
  listedAfter,
  listedRowsOf,
  listsFrom,
  questionIn,
  refusalIn,
  replyTo,
  resultsIn,
  rowsOf,
  stopReplyOf,
  toldGone,
  unmadeIn,
  unresolvedWordsOf,
};
