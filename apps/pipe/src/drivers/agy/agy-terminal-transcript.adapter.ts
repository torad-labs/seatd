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
import type { TerminalOwner, Turn } from "./agy-terminal-owner.types.ts";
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
  const { turn } = connection;
  if (!turn) {
    return;
  }
  const { step } = turn;
  if (step === undefined) {
    return;
  }
  const planner = rows.findLast(
    (row) =>
      row.type === "PLANNER_RESPONSE" &&
      row.source === "MODEL" &&
      row.status === "DONE" &&
      typeof row.step_index === "number" &&
      row.step_index > step,
  );
  if (!planner) {
    return;
  }
  if (permission(connection, turn, planner, frame)) {
    return;
  }
  // A stale permission panel cannot delay a real terminal record.
  const result = plannerEnd(
    rows,
    turn,
    connection.listener !== undefined,
    idle(frame, connection.keyboard.ui),
  );
  if (!result) {
    return;
  }
  if (turn.choice?.reply) {
    connection.observe({ kind: "withdrawn", id: turn.choice.reply.id });
  }
  connection.log(result.source);
  connection.routes.settleStop(false, true);
  connection.turn = undefined;
  connection.shown();
  connection.observe({ kind: "terminal", id: turn.id, status: "success", result });
  connection.keyboard.ownerFinished();
}

function inputReceipt(connection: TerminalOwner, row: JsonRecord): void {
  let { turn } = connection;
  const body = stringField(row, "content") ?? "";
  if (
    !(
      row.type === "USER_INPUT" &&
      row.source === "USER_EXPLICIT" &&
      row.status === "DONE" &&
      typeof row.step_index === "number"
    )
  ) {
    return;
  }
  const payload = USER_REQUEST.exec(body)?.[1];
  if (turn && turn.step === undefined && payload !== undefined && fingerprint(payload) === turn.fingerprint) {
    turn.fingerprint = "";
    turn.step = row.step_index;
    connection.observe({ kind: "ownerRead", id: turn.id, step: turn.step });
  } else if (payload !== undefined && (!turn || (turn.step !== undefined && turn.step < row.step_index))) {
    const first = connection.keyboard.first();
    if (first !== undefined && first !== "" && connection.keyboard.pickup(payload, row.step_index)) {
      if (!turn) {
        turn = { id: first, fingerprint: "" };
        connection.turn = turn;
      }
      turn.step = row.step_index;
    }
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
function permission(connection: TerminalOwner, turn: Turn, planner: JsonRecord, frame: string): boolean {
  // An identical command line on a later planner is a different
  // approval. An intervening partial redraw alone is not a new request.
  if (typeof planner.step_index !== "number") {
    return false;
  }
  clearPrevious(connection, turn, planner.step_index, frame);
  const line = activePermission(frame, connection.keyboard.ui);
  if (line !== undefined && line !== "" && (!turn.choice || turn.choice.lineHash !== fingerprint(line))) {
    const matches = arrayField(planner, "tool_calls")
      .filter(isJsonRecord)
      .filter((call) => call.name === "run_command" && recordField(call, "args")?.CommandLine === line);
    if (matches.length === 1) {
      if (turn.choice?.reply) {
        connection.observe({ kind: "withdrawn", id: turn.choice.reply.id });
      }
      const id = crypto.randomUUID();
      const args = required(recordField(matches[0], "args"));
      turn.choice = {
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

function clearPrevious(connection: TerminalOwner, turn: Turn, index: number, frame: string): void {
  if (turn.choice && turn.choice.planner !== index) {
    if (turn.choice.reply) {
      connection.observe({ kind: "withdrawn", id: turn.choice.reply.id });
    }
    turn.choice = undefined;
  }
  if (
    turn.choice?.reply &&
    (editor(frame, [], connection.keyboard.ui) || idle(frame, connection.keyboard.ui))
  ) {
    connection.observe({ kind: "withdrawn", id: turn.choice.reply.id });
    // A complete editor confirms this prompt is no longer addressed.
    // Keep only its planner cursor to suppress a stale redraw.
    turn.choice.reply = undefined;
  }
}

export { readTranscript };
