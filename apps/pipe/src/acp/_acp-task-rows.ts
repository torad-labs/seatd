import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";
import { backgroundTaskFromText } from "./acp-wakeup.policy.ts";

/*
 * Which rows Claude Desktop was shown for a name, read from the frames it was sent. Every row is started under a tool
 * use. The row of a task `agy` left of a call is under the task's own name on the session's wire, and under the
 * call's tool use in what Desktop is sent (`desktop-task-row-call.policy.ts`), where the task's name is never told.
 * So a test that asks for a task's row by the task's name is answered here on either: a call's result names the task
 * that use of the call left, and the backgrounded row started under that use is the task's. This is the one place
 * that reads a task's row by name, so no scenario knows which of the two it reads.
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

/** One use of a call id: the task its result said it left running, and the backgrounded row started under it. */
interface CallUse {
  task: string | undefined;
  row: string | undefined;
}

/** The tool uses the frame draws: the calls of an assistant message. */
function callsDrawnIn(frame: JsonRecord): readonly string[] {
  if (frame.type !== "assistant") {
    return [];
  }
  return arrayField(recordField(frame, "message"), "content")
    .filter(isJsonRecord)
    .filter((block) => block.type === "tool_use")
    .flatMap((block) => stringField(block, "id") ?? []);
}

/** What the frames say of each row, as they are read in order. */
interface RowsRead {
  /** The newest use of each call id: a call id drawn again is a use of its own. */
  readonly uses: Map<string, CallUse>;
  /** The use a backgrounded row was first started under, when its call was drawn in these frames. */
  readonly useOfRow: Map<string, CallUse>;
  /** The tool use each row was first started under. */
  readonly firstUnder: Map<string, string>;
  /** Each time a row was shown, in order. */
  readonly shown: string[];
}

/** A row's start: the first one ties a backgrounded row to the newest use of the call it is under. */
function readStart(read: RowsRead, frame: JsonRecord): void {
  const rowId = stringField(frame, "task_id");
  const toolUse = stringField(frame, "tool_use_id");
  if (frame.subtype !== "task_started" || rowId === undefined || toolUse === undefined) {
    return;
  }
  read.shown.push(rowId);
  if (read.firstUnder.has(rowId)) {
    return;
  }
  read.firstUnder.set(rowId, toolUse);
  const use = read.uses.get(toolUse);
  if (frame.is_backgrounded === true && use !== undefined && use.row === undefined) {
    use.row = rowId;
    read.useOfRow.set(rowId, use);
  }
}

/**
 * Each time Desktop was shown a row, oldest first; a row shown again is given again, under the name it had. A
 * backgrounded row started under a call is the row of the task that use of the call left running, whichever of the
 * row and the result naming the task came first. A row started under a call these frames never drew, as one carried
 * from an earlier session is, is known by the tool use it is under.
 */
function shownRowsIn(frames: readonly JsonRecord[]): readonly ShownRow[] {
  const read: RowsRead = { uses: new Map(), useOfRow: new Map(), firstUnder: new Map(), shown: [] };
  for (const frame of frames) {
    for (const call of callsDrawnIn(frame)) {
      read.uses.set(call, { task: undefined, row: undefined });
    }
    for (const [call, task] of tasksLeftIn(frame)) {
      const use = read.uses.get(call);
      if (use !== undefined) {
        use.task = task;
      }
    }
    readStart(read, frame);
  }
  return read.shown.map((rowId) => ({
    rowId,
    name: read.useOfRow.get(rowId)?.task ?? read.firstUnder.get(rowId) ?? "",
  }));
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

/**
 * Each time Desktop was shown a backgrounded row under the call it drew as `call`: the row of the task that call
 * left running, as Desktop knows it. A task whose leaving no result of a turn told, as one left after its turn had
 * ended, has no name in what Desktop is sent, and is asked of by its call here.
 */
function leftRowsOf(frames: readonly JsonRecord[], call: string): readonly string[] {
  return frames
    .filter((frame) => frame.subtype === "task_started" && frame.is_backgrounded === true)
    .filter((frame) => frame.tool_use_id === call)
    .flatMap((frame) => stringField(frame, "task_id") ?? []);
}

export { leftRowsOf, rowsShownOf, shownRowsIn };
