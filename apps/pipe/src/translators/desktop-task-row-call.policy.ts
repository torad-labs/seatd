import type { JsonRecord } from "../acp/acp.types.ts";
import { stringField, wireObject } from "../acp/acp-json.policy.ts";

/*
 * The tool use Claude Desktop is told a task's row is under: the one place that decides it, for both routes to
 * Desktop. A command left running is still the Bash call Desktop drew, so its row is told under that call and Desktop
 * keeps the one row it has: it draws a row of its own only for a task whose call it never drew. The session goes on
 * knowing the task by its own name, which Desktop is never told, so what Desktop asks of the call is asked of the
 * session by the task's name (`ownNameOf`).
 *
 * The session says which call a row was left of on the row's start alone (`of_tool_use_id` on its wire, `ofCall` in
 * the record), so the call is kept with the row, in the memory the caller holds for its session, until the row's end.
 * The Gemini route applies this to the record's facts (`desktop-translator-task-facts.service.ts`). Codex has no
 * translator, so it applies it to the session's frames where they leave for Desktop (`codex-open.service.ts`).
 */

/** The drawn tool call Desktop is told a task's row is under, and the session's own name for that row's task. */
interface ToldTaskCall {
  readonly told: string;
  readonly own: string;
}

/** For each open task row that was left of a drawn tool call, that call, by the row's id. */
type TaskRowCalls = Map<string, ToldTaskCall>;

/** A row as the session names it: the tool use its frames carry, and on its start the call it was left of. */
interface NamedTaskRow {
  readonly row: string;
  readonly call: string;
  readonly ofCall: unknown;
}

/**
 * The tool use Desktop is told the row is under: the call it was left of, from the start that says so until the
 * row's end, and otherwise the one the session names. A row started again with no call named, as on a connection
 * that knows the task alone, stays under the call it has.
 */
function callToldOf(calls: TaskRowCalls, { row, call, ofCall }: NamedTaskRow): string {
  if (typeof ofCall === "string") {
    calls.set(row, { told: ofCall, own: call });
  }
  return calls.get(row)?.told ?? call;
}

/** The row ended, however it did: the call it was told under is another row's to take from here on. */
function forgetTaskRow(calls: TaskRowCalls, row: string): void {
  calls.delete(row);
}

/**
 * The session's own name for what Desktop names by a tool use: the task whose open row Desktop was told under that
 * call, else the tool use itself. A call that is open again is a call of its own, in the foreground, and is asked of
 * by its own id: the task an earlier use of that id left running is not what Desktop asks of. Of several open rows
 * told under one call, the one started last is meant.
 */
function ownNameOf(
  calls: TaskRowCalls,
  named: { readonly toolUse: string; readonly isOpenAgain: boolean },
): string {
  if (named.isOpenAgain) {
    return named.toolUse;
  }
  let own = named.toolUse;
  for (const row of calls.values()) {
    if (row.told === named.toolUse) {
      ({ own } = row);
    }
  }
  return own;
}

/**
 * A frame of the session's wire as Desktop is sent it where no translator reads the wire: every frame of a task's row
 * names the tool use Desktop is told the row under, and none says which call the row was left of.
 */
function taskFrameToldOf(calls: TaskRowCalls, frame: JsonRecord): JsonRecord {
  const row = stringField(frame, "task_id");
  const call = stringField(frame, "tool_use_id");
  if (frame.type !== "system" || row === undefined || call === undefined) {
    return frame;
  }
  const { of_tool_use_id: ofCall, ...shown } = frame;
  const told = callToldOf(calls, { row, call, ofCall });
  if (frame.subtype === "task_notification") {
    forgetTaskRow(calls, row);
  }
  return { ...shown, ...wireObject([["tool_use_id", told]]) };
}

export type { TaskRowCalls };
export { callToldOf, forgetTaskRow, ownNameOf, taskFrameToldOf };
