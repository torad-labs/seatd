import type { JsonRecord } from "./acp.types.ts";

/*
 * How Claude Desktop reads the frames a Stop is answered with. This is the
 * one place that knows the wording of an answer to `stop_task` and the statuses a task row ends with, so a change in
 * what the product says is aligned here and no scenario is rewritten for it.
 *
 * A Stop is read as one of four things: the task has ended by it (`stopped`); it was made and the task's end has not
 * been seen yet, so it will be reported when it is (`requested`); there is no such running task (`gone`); or nothing
 * was done to the task (`refused`). Desktop's reply is success for all four, so they are read from the outcome the
 * translator logged with it, one word each (`acp-session-stop.policy.ts`). Desktop ends the row the moment a Stop is
 * answered with success and reads nothing else of the answer (Desktop 19.9903.1), so the row of a task that still
 * runs is listed again at once.
 *
 * A task whose state the product cannot prove is told so in words (`isUnresolvedWord`): it is shown neither as done
 * nor as stopped, and a frame that says so claims no end, whatever status carries it.
 */

/** What a row is told when its command no longer runs and nobody reported how it ended. */
const GONE = "No longer running; its outcome was not reported.";

/** How often the row `rowId` was told that it no longer runs, its outcome unreported. */
function toldGone(frames: readonly JsonRecord[], rowId: string): number {
  return frames.filter(
    (frame) => frame.subtype === "task_progress" && frame.task_id === rowId && frame.summary === GONE,
  ).length;
}

export { toldGone };
