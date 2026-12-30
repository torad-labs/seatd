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
import { plannerEnd } from "./agy-terminal-end.policy.ts";
import type { TerminalOwner } from "./agy-terminal-owner.types.ts";
import { terminalTask } from "./agy-terminal-task.policy.ts";

const USER_REQUEST = /^<USER_REQUEST>\n(?<message>[\s\S]*?)\n<\/USER_REQUEST>(?:\n|$)/u;
function readTranscript(connection: TerminalOwner, frame: string): void {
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
    inputReceipt(connection, row);
    observeTask(connection, row, owner);
    connection.cursor += 1;
  }
  projectResult(connection, rows, frame);
}

// Output-only join. Native steps are keys, never a lifecycle or an input gate.
// Re-read owner evidence on either channel. Do not guess from PreInvocation order.
function projectResult(connection: TerminalOwner, rows: readonly JsonRecord[], frame: string): void {
  const first = connection.recipients.entries().next().value;
  if (!first) {
    if (!connection.keyboard.has()) {
      connection.stop = undefined;
    }
    return;
  }
  const [id, step] = first;
  const { stop } = connection;
  if (stop?.step !== undefined && stop.step <= step) {
    connection.stop = undefined;
    return;
  }
  if (stop && stop.termination !== "natural") {
    finishStop(connection, id, stop.termination);
    return;
  }
  const latest = rows.findLast((row) => row.type === "PLANNER_RESPONSE" || row.type === "USER_INPUT");
  if (
    latest?.type === "PLANNER_RESPONSE" &&
    latest.status === "DONE" &&
    latest.source === "MODEL" &&
    typeof latest.step_index === "number" &&
    latest.step_index > step
  ) {
    permission(connection, latest, frame);
  }
  const result = plannerEnd(
    rows,
    step,
    stop,
    connection.listener === undefined && idle(frame, connection.keyboard.ui),
  );
  if (!result) {
    return;
  }
  connection.log(result.source);
  retire(connection);
  connection.routes.settleStop(false, true);
  connection.observe({ kind: "terminal", id, status: "success", result });
  connection.keyboard.ownerFinished();
}
function retire(connection: TerminalOwner): void {
  if (connection.permission?.reply) {
    connection.observe({ kind: "withdrawn", id: connection.permission.reply.id });
  }
  connection.permission = undefined;
  connection.recipients.clear();
  connection.stop = undefined;
}
function finishStop(connection: TerminalOwner, id: string, termination: string | undefined): void {
  retire(connection);
  connection.routes.settleStop(termination === "cancelled", termination === "custom_hook");
  let status: "interrupted" | "stopped" | "failed" = "failed";
  if (termination === "cancelled") {
    status = "interrupted";
  }
  if (termination === "custom_hook") {
    status = "stopped";
  }
  connection.observe({ kind: "terminal", id, status, result: { termination, source: "native_stop" } });
  connection.keyboard.ownerFinished();
}
function inputReceipt(connection: TerminalOwner, row: JsonRecord): void {
  if (
    row.type !== "USER_INPUT" ||
    row.source !== "USER_EXPLICIT" ||
    row.status !== "DONE" ||
    typeof row.step_index !== "number"
  ) {
    return;
  }
  const payload = USER_REQUEST.exec(stringField(row, "content") ?? "")?.[1];
  if (payload === undefined) {
    return;
  }
  for (const id of connection.keyboard.pickup(payload, row.step_index)) {
    connection.recipients.set(id, row.step_index);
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
      legacyTask(connection, task);
    }
  }
}
function legacyTask(connection: TerminalOwner, task: NonNullable<ReturnType<typeof terminalTask>>): void {
  let kind: "taskStarted" | "taskEnded";
  if (task.state === "RUNNING") {
    kind = "taskStarted";
  } else {
    kind = "taskEnded";
  }

  let outcome: "failed" | "completed";
  if (task.state === "DONE") {
    outcome = "completed";
  } else {
    outcome = "failed";
  }
  connection.observe({
    kind,
    task: task.task,
    call: task.task,
    id: task.task,
    category: "command",
    description: "Background command",
    ...(task.state !== "RUNNING" && { outcome }),
  });
}
function permission(connection: TerminalOwner, planner: JsonRecord, frame: string): boolean {
  // An identical command line on a later planner is a different
  // approval. An intervening partial redraw alone is not a new request.
  if (typeof planner.step_index !== "number") {
    return false;
  }
  clearPrevious(connection, planner.step_index, frame);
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
      return true;
    }
  }

  return false;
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

export { readTranscript };
