import { arrayField, canonicalJsonOf, isJsonRecord, recordField } from "../../acp/acp-json.policy.ts";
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
import { inputAddress, pendingPlanner } from "./agy-terminal-replies.service.ts";
import { legacyTask, terminalTask } from "./agy-terminal-task.policy.ts";

// Read the owner's current input at the instant a physical cancel is issued.
// This is a lower bound for correlating its Stop, never a reason to refuse the key.
function nativeInputStep(profile: string, root: string, stop?: Stop): number | undefined {
  try {
    const rows = ownerRows(join(profile, "brain", root, ".system_generated/logs/transcript_full.jsonl"));
    if (rows) {
      const end = stop?.step;
      if (end !== undefined) {
        return replyStep(
          rows.filter((row) => typeof row.step_index === "number" && row.step_index <= end),
          stop,
        );
      }
      return replyStep(rows, stop);
    }
  } catch (error: unknown) {
    if (!(error instanceof Error)) {
      throw error;
    }
  }
}
function readTranscript(connection: TerminalOwner, frame: string, stop?: Stop): void {
  const root = join(connection.profile, "brain");
  const owner = connection.currentOwner();
  if (!(owner !== undefined && owner !== "")) {
    return;
  }
  const path = join(root, owner, ".system_generated/logs/transcript_full.jsonl");
  const rows = ownerRows(path);
  if (!rows) {
    if (stop) {
      projectResult(connection, [], stop);
    }
    return;
  }
  connection.transcriptWatch ??= watchOwner(path, () => connection.redraw());
  for (const row of rows.slice(connection.cursor)) {
    indexedReply(connection, rows, row);
    inputAddress(connection, rows, row);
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
  let id: string | undefined;
  if (step !== undefined) {
    id = connection.outputIds.get(step);
  }
  if (step === undefined || id === undefined) {
    pendingPlanner(connection, source, stop);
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
  if (stop && isIdle) {
    endPromotion(connection);
  }
  pendingPlanner(connection, source, stop, { step, id });
}
function indexedReply(connection: TerminalOwner, rows: readonly JsonRecord[], row: JsonRecord): void {
  const step = row.step_index;
  if (typeof step !== "number") {
    return;
  }
  const id = connection.outputIds.get(step);
  if (id === undefined) {
    return;
  }
  connection.outputIds.delete(step);
  if (row.type !== "PLANNER_RESPONSE") {
    return;
  }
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
// A later ordinary pickup of queued text cannot confirm a Send Now
// into this parent. Keep the input addresses for their own receipts.
function endPromotion(connection: TerminalOwner): void {
  if (connection.keyboard.action?.kind === "promote") {
    connection.keyboard.resolve("uncertain");
  }
}
function finishReply(
  connection: TerminalOwner,
  id: string,
  result: NonNullable<ReturnType<typeof plannerEnd>>,
  isIdle: boolean,
): void {
  if (isIdle) {
    endPromotion(connection);
  }
  connection.log(result.source);
  connection.observe({ kind: "terminal", id, status: "success", isIdle, result });
}
function finishStop(
  connection: TerminalOwner,
  id: string,
  termination: Stop["termination"],
  isIdle: boolean,
): void {
  if (isIdle) {
    endPromotion(connection);
  }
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
      // Consume the one launch address on AGY's explicit RUNNING envelope.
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

export { disconnectReplies, nativeInputStep, readTranscript };
