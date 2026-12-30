import {
  arrayField,
  canonicalJsonOf,
  isJsonRecord,
  recordField,
  stringField,
} from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { join } from "../../adapters/host-files/agy-folder.policy.ts";
import { ownerRows, watchOwner } from "../../adapters/host-files/agy-interactive-profile.adapter.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { required } from "../../stream/operation-value.policy.ts";
import { editor } from "./agy-editor.policy.ts";
import { idle } from "./agy-picker.policy.ts";
import { activePermission, fingerprint } from "./agy-prompt.policy.ts";
import { addressesFailure, plannerEnd, replyStep, type Stop } from "./agy-terminal-end.policy.ts";
import type { TerminalOwner } from "./agy-terminal-owner.types.ts";
import { legacyTask, terminalTask } from "./agy-terminal-task.policy.ts";

const USER_REQUEST = /^<USER_REQUEST>\n(?<message>[\s\S]*?)\n<\/USER_REQUEST>(?:\n|$)/u;
function readTranscript(connection: TerminalOwner, frame: string, stop?: Stop): void {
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
  for (const row of rows.slice(connection.cursor)) {
    inputAddress(connection, rows, row);
    indexedReply(connection, rows, row);
    observeTask(connection, row, owner);
    connection.cursor += 1;
  }
  const latest = rows.findLast((row) => row.type === "PLANNER_RESPONSE" || row.type === "USER_INPUT");
  if (latest && typeof latest.step_index === "number") {
    clearPrevious(connection, latest.step_index, frame);
  }
  if (latest?.type === "PLANNER_RESPONSE" && latest.status === "DONE" && latest.source === "MODEL") {
    permission(connection, latest, frame);
  }
  if (stop || (connection.listener === undefined && idle(frame, connection.keyboard.ui))) {
    projectResult(connection, rows, stop);
  }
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
  connection.observe({
    kind: "terminal",
    id,
    status,
    isIdle,
    result: { termination, source: "native_stop" },
  });
}
function inputAddress(connection: TerminalOwner, rows: readonly JsonRecord[], row: JsonRecord): void {
  const step = row.step_index;
  if (
    row.type !== "USER_INPUT" ||
    row.source !== "USER_EXPLICIT" ||
    row.status !== "DONE" ||
    typeof step !== "number"
  ) {
    return;
  }
  const payload = USER_REQUEST.exec(stringField(row, "content") ?? "")?.[1];
  if (payload === undefined) {
    return;
  }
  const group = connection.keyboard.pickup(payload, step);
  if (group.length === 1) {
    connection.outputIds.set(step, required(group[0]));
  } else if (group.length > 1) {
    // A grouped USER_INPUT names multiple messages. Route the single
    // reply only when AGY shows the parent tool call it continued.
    const prior = rows.slice(0, connection.cursor);
    const planner = prior.findLast((r) => r.type === "PLANNER_RESPONSE" || r.type === "USER_INPUT");
    const parent = prior.findLast((r) => r.type === "USER_INPUT")?.step_index;
    if (
      planner?.type === "PLANNER_RESPONSE" &&
      arrayField(planner, "tool_calls").length > 0 &&
      typeof parent === "number"
    ) {
      moveAddress(connection, parent, step);
    }
  }
}
function moveAddress(connection: TerminalOwner, from: number, to: number): void {
  const id = connection.outputIds.get(from);
  if (id !== undefined) {
    connection.outputIds.delete(from);
    connection.outputIds.set(to, id);
  }
}
function observeTask(connection: TerminalOwner, row: JsonRecord, owner: string): void {
  if (connection.options.standard) {
    connection.routes.tasks.childResult(owner, row);
    // A terminal foreground tool result retires its launch address.
    // Only the independent background completion envelope can end a task.
    if (
      row.source === "MODEL" &&
      row.type === "GENERIC" &&
      (row.status === "ERROR" || row.status === "DONE") &&
      !arrayField(row, "truncated_fields").includes("content")
    ) {
      connection.routes.tasks.step({ [wireNames.stepIndex]: row.step_index, state: row.status }, owner);
    }
  }
  const task = terminalTask(row, owner);
  if (task) {
    if (connection.options.standard) {
      // The transcript and the next invocation can witness the same start.
      // Consume the one launch address. A stopped address cannot finish twice.
      if (task.state === "RUNNING") {
        connection.routes.tasks.running(task.index, owner);
      } else {
        connection.routes.tasks.step(
          {
            state: task.state,
            [wireNames.stepIndex]: task.index,
            [wireNames.stepType]: "tool",
            [wireNames.toolName]: "run_command",
          },
          owner,
        );
      }
    } else {
      connection.observe(legacyTask(task));
    }
  }
}
function permission(connection: TerminalOwner, planner: JsonRecord, frame: string): void {
  // An identical command line on a later planner is a different
  // approval. An intervening partial redraw alone is not a new request.
  if (typeof planner.step_index !== "number") {
    return;
  }
  const line = activePermission(frame, connection.keyboard.ui);
  if (
    line !== undefined &&
    line !== "" &&
    (!connection.permission || connection.permission.lineHash !== fingerprint(line))
  ) {
    const matches = arrayField(planner, "tool_calls")
      .filter(isJsonRecord)
      .filter((call) => call.name === "run_command" && recordField(call, "args")?.CommandLine === line);
    if (matches.length === 1) {
      if (connection.permission?.reply) {
        connection.observe({ kind: "withdrawn", id: connection.permission.reply.id });
      }
      const id = crypto.randomUUID();
      const args = required(recordField(matches[0], "args"));
      connection.permission = {
        lineHash: fingerprint(line),
        planner: planner.step_index,
        reply: { id, inputHash: fingerprint(canonicalJsonOf(args)) },
      };
      connection.observe({ kind: "ask", id, call: id, name: "run_command", input: args });
    }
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
    (editor(frame, [], connection.keyboard.ui) || idle(frame, connection.keyboard.ui))
  ) {
    connection.observe({ kind: "withdrawn", id: connection.permission.reply.id });
    // A complete editor confirms this prompt is no longer addressed.
    // Keep only its planner cursor to suppress a stale redraw.
    connection.permission.reply = undefined;
  }
}

function disconnectReplies(connection: TerminalOwner): void {
  const owner = connection.currentOwner();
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
