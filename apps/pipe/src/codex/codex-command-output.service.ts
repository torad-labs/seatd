import type { JsonRecord } from "../acp/acp.types.ts";
import { controlError, controlOk } from "../acp/acp-control-frames.policy.ts";
import { stringField, wireObject } from "../acp/acp-json.policy.ts";
import type { CodexAsked, CodexLineState, CodexState } from "./codex.types.ts";
import type { CommandOutput } from "./codex-running.types.ts";

/*
 * What each command Codex runs has printed so far. Codex sends a command's output as it is printed, and all of it once
 * more when the command ends; the session keeps the end of it, as much as Claude Code gives (its `get_task_output`
 * answers with the last 8 KiB), for a command running or over, also once its Codex was restarted or lost.
 */

const TAIL_BYTES = 8192;
/** The bytes that continue a character in UTF-8 are all from the first of these up to the second. */
const CONTINUES_FROM = 0x80;
const CONTINUES_BELOW = 0xc0;

const encoder = new TextEncoder();
/** Keeps a byte order mark, which is part of what the command printed. */
const decoder = new TextDecoder("utf-8", Object.fromEntries([["ignoreBOM", true]]));

function sizeOf(text: string): number {
  return encoder.encode(text).length;
}

function tailOf(text: string): string {
  const bytes = encoder.encode(text);
  let start = Math.max(0, bytes.length - TAIL_BYTES);
  if (start > 0) {
    // Not from inside a character.
    start = bytes.findIndex((byte, at) => at >= start && !(byte >= CONTINUES_FROM && byte < CONTINUES_BELOW));
  }
  return decoder.decode(bytes.subarray(start));
}

function outputOf(state: CodexLineState, id: string): CommandOutput {
  const known = state.outputs.get(id);
  if (known !== undefined) {
    return known;
  }
  const opened: CommandOutput = { tail: "", totalBytes: 0 };
  state.outputs.set(id, opened);
  return opened;
}

/** Codex says the command of step `id` printed `delta`. */
function addCommandOutput(state: CodexLineState, id: string, delta: string): void {
  const held = outputOf(state, id);
  held.tail = tailOf(held.tail + delta);
  held.totalBytes += sizeOf(delta);
}

/** Codex says all that the command of step `id` printed, as it ended. */
function settleCommandOutput(state: CodexLineState, id: string, whole: string): void {
  const held = outputOf(state, id);
  held.tail = tailOf(whole);
  held.totalBytes = sizeOf(whole);
}

/** Desktop knows the command of step `id` by `task` from here on: its output is found by either name. */
function nameCommandOutput(state: CodexLineState, id: string, task: string): void {
  state.outputs.set(task, outputOf(state, id));
}

/** Notes a command's output from the start of its step, so that one that has printed nothing is answered so. */
function openCommandOutput(state: CodexLineState, step: JsonRecord): void {
  const id = stringField(step, "id");
  if (id !== undefined) {
    outputOf(state, id);
  }
}

/** Desktop asks what a command has printed. The words for one not known here are the ones Desktop reads as no output. */
function answerCodexTaskOutput(state: CodexState, { requestId, request }: CodexAsked): void {
  const taskId = stringField(request, "task_id");
  if (taskId === undefined || taskId.length === 0) {
    state.deps.writeLine(controlError(requestId, "get_task_output: task_id must be a string"));
    return;
  }
  const held = state.outputs.get(taskId);
  if (held === undefined) {
    state.deps.writeLine(
      controlError(requestId, "get_task_output: no shell or Monitor task with that task_id in this session"),
    );
    return;
  }
  state.deps.writeLine(
    controlOk(
      requestId,
      wireObject([
        ["task_id", taskId],
        ["output", held.tail],
        ["truncated", held.totalBytes > sizeOf(held.tail)],
        ["total_bytes", held.totalBytes],
      ]),
    ),
  );
}

export { addCommandOutput, answerCodexTaskOutput, nameCommandOutput, openCommandOutput, settleCommandOutput };
