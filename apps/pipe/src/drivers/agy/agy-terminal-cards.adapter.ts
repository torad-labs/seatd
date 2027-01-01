import { questionCardOf } from "../../acp/acp-elicitation.policy.ts";
import { arrayField, stringField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { stepStatusOf } from "../../acp/acp-wakeup.policy.ts";
import { join } from "../../adapters/host-files/agy-folder.policy.ts";
import { ownerRows } from "../../adapters/host-files/agy-interactive-profile.adapter.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { questions } from "./agy-direct-approval.policy.ts";
import type { AgyHookRun } from "./agy-pipe.types.ts";
import { sayAnswer } from "./agy-terminal-live.adapter.ts";
import type { TerminalOwner } from "./agy-terminal-owner.types.ts";
import { terminalTask } from "./agy-terminal-task.policy.ts";

/*
 * What AGY does in the chat itself, as its hook and its transcript tell it: each call, its result, and what AGY said
 * beside a call. The only thing kept is the address of a call still running: its step names its result.
 */

/** A call AGY is about to make, told before anyone is asked about it. */
function rootCall(connection: TerminalOwner, run: AgyHookRun): void {
  const { step, call, root } = run;
  if (run.event !== "PreToolUse" || step === undefined || call === undefined) {
    return;
  }
  const { cursors } = connection.childWire;
  const cursor = cursors.get(root) ?? { parent: "", offset: 0, calls: new Map<number, string>() };
  cursors.set(root, cursor);
  if (cursor.calls.has(step)) {
    return;
  }
  cursor.calls.set(step, call.id);
  const batch = questions(run)?.[0];
  const card = batch && questionCardOf(batch);
  const contentBlock = {
    kind: "tool" as const,
    name: card?.name ?? call.name,
    input: card?.input ?? call.input,
    call: call.id,
  };
  connection.observe({ kind: "message", id: root, step, contentBlock });
}

function rootText(connection: TerminalOwner, row: JsonRecord, step: number): void {
  // What was written of an answer that was cut is told here, unless a Stop told it from AGY's own record before.
  const isCut = row.status === "CANCELED" && connection.live?.step === step;
  if (isCut || row.status === "DONE") {
    const text = stringField(row, "content") ?? "";
    sayAnswer(connection, { step, text, model: stringField(row, "model") ?? "" });
  }
}

/** One new row of the chat's own transcript. */
function rootRow(connection: TerminalOwner, row: JsonRecord, owner: string): void {
  const step = row.step_index;
  if (row.source !== "MODEL" || typeof step !== "number") {
    return;
  }
  if (row.type === "PLANNER_RESPONSE") {
    rootText(connection, row, step);
    return;
  }
  const calls = connection.childWire.cursors.get(owner)?.calls;
  const call = calls?.get(step);
  const state = stepStatusOf(row);
  if (row.type !== "GENERIC" || call === undefined || state === "RUNNING") {
    return;
  }
  calls?.delete(step);
  const text = stringField(row, "content") ?? "";
  const contentBlock = { kind: "result" as const, call, text, isError: state !== "DONE" };
  connection.observe({ kind: "message", id: owner, step, contentBlock });
}

function observeTask(connection: TerminalOwner, row: JsonRecord, owner: string): void {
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
  const task = terminalTask(row, owner);
  if (task) {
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
  }
}

/**
 * AGY ends an agent at the person's no to a call of its, and runs no hook for it: the last row of that agent's record
 * is the refused call. Read on each redraw while a no typed is not in it yet, and never otherwise.
 */
function endRefused(connection: TerminalOwner): void {
  const { childWire, profile, routes } = connection;
  for (const [child, step] of routes.tasks.refusals) {
    const path = join(profile, "brain", child, ".system_generated/logs/transcript_full.jsonl");
    const row = ownerRows(path)?.at(-1);
    if (row?.step_index === step && (row.status === "ERROR" || row.status === "CANCELED")) {
      childWire.last(child, row, connection.observe);
      routes.tasks.refusedChild(child);
    }
  }
}

export { endRefused, observeTask, rootCall, rootRow };
