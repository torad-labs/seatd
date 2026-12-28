import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";
import { backgroundTaskFromText } from "./acp-wakeup.policy.ts";

/*
 * Which rows Claude Desktop was shown for a name, read from the frames it was sent. Every row is started under a tool
 * use. The row of a task `agy` left of a call is under the task's own name on the session's wire, and under the
 * call's tool use in what Desktop is sent (`desktop-task-row-call.policy.ts`), where the task's name is never told.
 * So a test that asks for a task's row by the task's name is answered here on either: a call's result names the task
 * it left, and the first backgrounded row started under that call is the task's, whichever of the two Desktop was
 * sent first. This is the one place that reads a task's row by name, so no scenario knows which of the two it reads.
 */

/** A row Desktop was shown, and what it is known by: the task its call's result named, else the row's tool use. */
interface ShownRow {
  readonly rowId: string;
  readonly name: string;
}

function textOf(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .filter(isJsonRecord)
    .map((part) => stringField(part, "text") ?? "")
    .join("\n");
}

/** The task each tool result of the frame says its call left running, with the tool use of that call. */
function tasksLeftIn(frame: JsonRecord): readonly (readonly [string, string])[] {
  const left: [string, string][] = [];
  if (frame.type !== "user") {
    return left;
  }
  for (const block of arrayField(recordField(frame, "message"), "content").filter(isJsonRecord)) {
    const toolUse = stringField(block, "tool_use_id");
    const task = backgroundTaskFromText(textOf(block.content))?.taskId;
    if (block.type === "tool_result" && toolUse !== undefined && task !== undefined) {
      left.push([toolUse, task]);
    }
  }
  return left;
}

/**
 * The tasks each call's results named whose rows are under that call, by the call's tool use, oldest first: a call
 * id used again leaves a task each time. A task with a row under its own name is left out: that row is the task's,
 * and no row of its call is taken for it. The whole of `frames` is read first, because a task's row may be started
 * before or after the result that names the task.
 */
function tasksUnderCalls(frames: readonly JsonRecord[]): Map<string, string[]> {
  const left = new Map<string, string[]>();
  for (const [call, task] of frames.flatMap(tasksLeftIn)) {
    left.set(call, [...(left.get(call) ?? []), task]);
  }
  for (const frame of frames) {
    const named = stringField(frame, "tool_use_id");
    if (frame.subtype === "task_started" && named !== undefined) {
      for (const tasks of left.values()) {
        const at = tasks.indexOf(named);
        if (at >= 0) {
          tasks.splice(at, 1);
        }
      }
    }
  }
  return left;
}

/**
 * What a row first shown by `frame` under `toolUse` is known by: a backgrounded row under a call whose result named
 * a task is that task's, the oldest such task no row has taken, and `left` gives the task up to it.
 */
function nameOfNewRow(left: Map<string, string[]>, frame: JsonRecord, toolUse: string): string {
  if (frame.is_backgrounded !== true) {
    return toolUse;
  }
  return left.get(toolUse)?.shift() ?? toolUse;
}

/** Each time Desktop was shown a row, oldest first; a row shown again is given again, under the name it had. */
function shownRowsIn(frames: readonly JsonRecord[]): readonly ShownRow[] {
  const left = tasksUnderCalls(frames);
  const names = new Map<string, string>();
  const shown: ShownRow[] = [];
  for (const frame of frames) {
    const rowId = stringField(frame, "task_id");
    const toolUse = stringField(frame, "tool_use_id");
    if (frame.subtype === "task_started" && rowId !== undefined && toolUse !== undefined) {
      const name = names.get(rowId) ?? nameOfNewRow(left, frame, toolUse);
      names.set(rowId, name);
      shown.push({ rowId, name });
    }
  }
  return shown;
}

/**
 * The rows Desktop was shown for `name` (a call's tool use, or the task `agy` made of a call), oldest first, once
 * for each time one was shown.
 */
function rowsShownOf(frames: readonly JsonRecord[], name: string): readonly string[] {
  return shownRowsIn(frames)
    .filter((row) => row.name === name)
    .map((row) => row.rowId);
}

export { rowsShownOf, shownRowsIn };
