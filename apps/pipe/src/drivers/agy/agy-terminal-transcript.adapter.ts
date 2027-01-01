import { arrayField, stringField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { join } from "../../adapters/host-files/agy-folder.policy.ts";
import { ownerRows, watchOwner } from "../../adapters/host-files/agy-interactive-profile.adapter.ts";
import { editor } from "./agy-editor.policy.ts";
import { idle } from "./agy-picker.policy.ts";
import { observeTask, rootRow } from "./agy-terminal-cards.adapter.ts";
import { addressesFailure, plannerEnd, replyStep, type Stop } from "./agy-terminal-end.policy.ts";
import { endLive, streamAnswer } from "./agy-terminal-live.adapter.ts";
import type { TerminalOwner } from "./agy-terminal-owner.types.ts";
import { permission } from "./agy-terminal-permission.adapter.ts";
import { completeCover } from "./agy-terminal-receipt.service.ts";

const USER_REQUEST = /^<USER_REQUEST>\n(?<message>[\s\S]*?)\n<\/USER_REQUEST>(?:\n|$)/u;
function readTranscript(
  connection: TerminalOwner,
  frame: string,
  stop?: Stop,
): readonly JsonRecord[] | undefined {
  const root = join(connection.profile, "brain");
  const owner = connection.currentOwner();
  if (!(owner !== undefined && owner !== "")) {
    return;
  }
  const path = join(root, owner, ".system_generated/logs/transcript_full.jsonl");
  const rows = ownerRows(path);
  if (!rows) {
    return;
  }
  connection.transcriptWatch ??= watchOwner(path, () => connection.redraw());
  const fresh = rows.slice(connection.cursor);
  const hasCover = orderedRead(connection, rows, fresh);
  for (const row of fresh) {
    rootRow(connection, row, owner);
    inputAddress(connection, rows, row, hasCover);
    indexedReply(connection, rows, row);
    observeTask(connection, row, owner);
    connection.cursor += 1;
  }
  const latest = rows.findLast((row) => row.type === "PLANNER_RESPONSE" || row.type === "USER_INPUT");
  if (latest && typeof latest.step_index === "number") {
    clearPrevious(connection, latest.step_index, frame);
  }
  if (latest?.type === "PLANNER_RESPONSE" && latest.status === "DONE" && latest.source === "MODEL") {
    permission(connection, latest, frame, owner);
  }
  if (stop || (connection.listener === undefined && idle(frame, connection.keyboard.ui))) {
    projectResult(connection, rows, stop);
  }
  streamAnswer(connection, rows);
  return rows;
}

// A Stop with an index addresses exactly that slice of the native log. An
// unindexed Stop cannot disambiguate two outstanding Desktop reply addresses.
function projectResult(connection: TerminalOwner, rows: readonly JsonRecord[], stop?: Stop): void {
  const end = stop?.step;
  let source = rows;
  if (end !== undefined) {
    source = rows.filter((r) => typeof r.step_index === "number" && r.step_index <= end);
  }
  const step = replyStep(source, stop);
  if (step === undefined) {
    connection.log("unaddressed result");
    return;
  }
  const id = connection.outputIds.get(step);
  if (id === undefined) {
    return;
  }
  const isIdle = source.length === rows.length;
  if (stop && stop.termination !== "natural") {
    if (!addressesFailure(source, step, end)) {
      connection.log("unaddressed Stop");
      return;
    }
    if (
      connection.permission &&
      connection.permission.planner > step &&
      (end === undefined || connection.permission.planner <= end)
    ) {
      clearPrevious(connection, step, "");
    }
    connection.outputIds.delete(step);
    finishStop(connection, id, stop.termination, isIdle);
    return;
  }
  const result = plannerEnd(source, step, stop, !stop);
  if (result) {
    connection.outputIds.delete(step);
    finishReply(connection, id, result, isIdle);
    return;
  }
  // Stop can beat its planner to disk. Recheck both native step
  // addresses when it arrives, in case an intervening input appears.
  if (
    end !== undefined &&
    end > step &&
    !source.some((row) => row.step_index === end) &&
    !plannerEnd(source, step, undefined, true)
  ) {
    connection.outputIds.set(end, id);
  }
}
function indexedReply(connection: TerminalOwner, rows: readonly JsonRecord[], row: JsonRecord): void {
  const step = row.step_index;
  if (row.type !== "PLANNER_RESPONSE" || typeof step !== "number") {
    return;
  }
  const id = connection.outputIds.get(step);
  if (id === undefined) {
    return;
  }
  connection.outputIds.delete(step);
  const input = rows.slice(0, connection.cursor).findLast((r) => r.type === "USER_INPUT")?.step_index;
  if (typeof input !== "number" || connection.outputIds.get(input) !== id) {
    connection.log("unaddressed planner");
    return;
  }
  const result = plannerEnd([row], input, { termination: "natural", step }, false);
  if (result) {
    connection.outputIds.delete(input);
    finishReply(connection, id, result, connection.cursor === rows.length - 1);
  }
}
function finishReply(
  connection: TerminalOwner,
  id: string,
  result: NonNullable<ReturnType<typeof plannerEnd>>,
  isIdle: boolean,
): void {
  connection.log(result.source);
  connection.observe({ kind: "terminal", id, status: "success", isIdle, result });
}
function finishStop(
  connection: TerminalOwner,
  id: string,
  termination: Stop["termination"],
  isIdle: boolean,
): void {
  let status: "interrupted" | "stopped" | "failed" = "failed";
  if (termination === "cancelled") {
    status = "interrupted";
  }
  if (termination === "custom_hook") {
    status = "stopped";
  }
  endLive(connection);
  connection.observe({
    kind: "terminal",
    id,
    status,
    isIdle,
    result: { termination, source: "native_stop" },
  });
}
function explicitInput(row: JsonRecord): string | undefined {
  if (row.type !== "USER_INPUT" || row.source !== "USER_EXPLICIT" || row.status !== "DONE") {
    return;
  }
  return USER_REQUEST.exec(stringField(row, "content") ?? "")?.[1];
}
function orderedRead(
  connection: TerminalOwner,
  rows: readonly JsonRecord[],
  fresh: readonly JsonRecord[],
): boolean {
  const inputs: string[] = [];
  const explicit = fresh.filter((record) => record.type === "USER_INPUT");
  if (explicit.length < 2) {
    return false;
  }
  const prior = rows
    .slice(0, connection.cursor)
    .findLast((record) => record.type === "USER_INPUT")?.step_index;
  let previous = -1;
  if (typeof prior === "number") {
    previous = prior;
  }
  for (const row of explicit) {
    const text = explicitInput(row);
    const step = row.step_index;
    if (text === undefined || typeof step !== "number" || !Number.isSafeInteger(step) || step <= previous) {
      return false;
    }
    if (row.content !== `<USER_REQUEST>\n${text}\n</USER_REQUEST>`) {
      return false;
    }
    previous = step;
    inputs.push(text);
  }
  return completeCover(connection.keyboard, inputs);
}
function inputAddress(
  connection: TerminalOwner,
  rows: readonly JsonRecord[],
  row: JsonRecord,
  hasCover: boolean,
): void {
  const step = row.step_index;
  const payload = explicitInput(row);
  if (typeof step !== "number" || payload === undefined) {
    return;
  }
  const prior = rows.slice(0, connection.cursor);
  const before = prior.findLast((r) => r.type === "PLANNER_RESPONSE" || r.type === "USER_INPUT");
  const parent = prior.findLast((r) => r.type === "USER_INPUT")?.step_index;
  let id: string | undefined;
  if (typeof parent === "number") {
    id = connection.outputIds.get(parent);
  }
  if (before?.type === "USER_INPUT" && typeof parent === "number" && id !== undefined) {
    // AGY took this input with no reply to the one before it. That answer was cut off, as its own send-now key
    // does, and only the transcript says so: AGY runs no Stop for it. Desktop hears that before the new input.
    const result = { termination: "cancelled", source: "native_transcript" };
    endLive(connection);
    connection.outputIds.delete(parent);
    connection.observe({ kind: "terminal", id, status: "interrupted", isIdle: false, result });
  }
  let group = connection.keyboard.pickup(payload, step, hasCover);
  const { planned } = connection.keyboard.ui.labels;
  if (group.length === 0 && payload.startsWith(planned)) {
    // While it plans, AGY records an input behind the command that says so.
    group = connection.keyboard.pickup(payload.slice(planned.length), step);
  }
  const isSteer = before?.type === "PLANNER_RESPONSE" && arrayField(before, "tool_calls").length > 0;
  if (isSteer && group.length > 1 && typeof parent === "number" && id !== undefined) {
    // A group that continues the parent's tool call is answered by the parent's reply.
    connection.outputIds.delete(parent);
    connection.outputIds.set(step, id);
    return;
  }
  const last = group.at(-1);
  if (last !== undefined) {
    // AGY answers an input once. Messages it sent as one input share that reply, addressed to the last of them.
    connection.outputIds.set(step, last);
  }
}
function clearPrevious(connection: TerminalOwner, index: number, frame: string): void {
  if (connection.permission && connection.permission.planner !== index) {
    if (connection.permission.reply) {
      connection.observe({ kind: "withdrawn", id: connection.permission.reply.id });
    }
    connection.permission = undefined;
  }
  if (
    connection.permission?.reply &&
    (editor(frame, connection.keyboard.ui) || idle(frame, connection.keyboard.ui))
  ) {
    connection.observe({ kind: "withdrawn", id: connection.permission.reply.id });
    // A complete editor confirms this prompt is no longer addressed.
    // Keep only its planner cursor to suppress a stale redraw.
    connection.permission.reply = undefined;
  }
}

function disconnectReplies(connection: TerminalOwner): void {
  const owner = connection.currentOwner();
  endLive(connection);
  if (owner === undefined || owner === "") {
    return;
  }
  const path = join(connection.profile, "brain", owner, ".system_generated/logs/transcript_full.jsonl");
  for (const row of ownerRows(path) ?? []) {
    const step = row.step_index;
    if (row.type === "USER_INPUT" && typeof step === "number") {
      const id = connection.outputIds.get(step);
      if (id !== undefined) {
        connection.outputIds.delete(step);
        connection.observe({ kind: "lost", id });
      }
    }
  }
}

export { disconnectReplies, readTranscript };
