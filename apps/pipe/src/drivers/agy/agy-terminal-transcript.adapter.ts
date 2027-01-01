import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { join } from "../../adapters/host-files/agy-folder.policy.ts";
import { ownerRows, watchOwner } from "../../adapters/host-files/agy-interactive-profile.adapter.ts";
import { editor } from "./agy-editor.policy.ts";
import { idle } from "./agy-picker.policy.ts";
import { finishReply, inputAddress, orderedRead, ownNews } from "./agy-terminal-address.adapter.ts";
import { observeTask, rootRow } from "./agy-terminal-cards.adapter.ts";
import {
  addressesFailure,
  isShortened,
  opensAnswer,
  plannerEnd,
  replyStep,
  type Stop,
  UNASKED,
} from "./agy-terminal-end.policy.ts";
import { endLive, streamAnswer } from "./agy-terminal-live.adapter.ts";
import type { TerminalOwner } from "./agy-terminal-owner.types.ts";
import { permission } from "./agy-terminal-permission.adapter.ts";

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
    ownNews(connection, rows, row);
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

/** AGY ended an answer for a reason other than having said all of it. */
function endUnnatural(
  connection: TerminalOwner,
  rows: readonly JsonRecord[],
  over: { readonly id: string; readonly step: number; readonly stop: Stop; readonly isIdle: boolean },
): void {
  const { id, step, stop, isIdle } = over;
  const { permission: asked, keyboard } = connection;
  if (!addressesFailure(rows, step, stop.step)) {
    connection.log("unaddressed Stop");
    return;
  }
  if (asked && asked.planner > step && (stop.step === undefined || asked.planner <= stop.step)) {
    clearPrevious(connection, step, "");
  }
  connection.outputIds.delete(step);
  if (stop.termination === "custom_hook" && isShortened(rows, step, keyboard.ui.labels.compact)) {
    finishReply(connection, id, { response: "", model: undefined, step, source: "compaction" }, isIdle);
  } else {
    finishStop(connection, id, stop.termination, isIdle);
  }
}
// A Stop with an index addresses exactly that slice of the native log. One without ends the newest input AGY has read:
// whatever came before it ended when AGY read it.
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
    endUnnatural(connection, source, { id, step, stop, isIdle });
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
  const input = rows.slice(0, connection.cursor).findLast(opensAnswer)?.step_index;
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
    if (opensAnswer(row) && typeof step === "number") {
      const id = connection.outputIds.get(step);
      connection.outputIds.delete(step);
      if (id !== undefined && id !== UNASKED) {
        connection.observe({ kind: "lost", id });
      }
    }
  }
}

export { disconnectReplies, readTranscript };
