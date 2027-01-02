import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { join } from "../../adapters/host-files/agy-folder.policy.ts";
import { ownerRows, watchOwner } from "../../adapters/host-files/agy-interactive-profile.adapter.ts";
import type { AgyHookRun } from "./agy-pipe.types.ts";
import { finishReply, inputAddress, ownNews } from "./agy-terminal-address.adapter.ts";
import { observeTask, rootRow } from "./agy-terminal-cards.adapter.ts";
import { hookRefusal, isShortened, opensAnswer, plannerEnd, UNASKED } from "./agy-terminal-end.policy.ts";
import { endLive, streamAnswer } from "./agy-terminal-live.adapter.ts";
import type { TerminalOwner } from "./agy-terminal-owner.types.ts";

/** Where AGY keeps its record of a chat. */
function recordPath(connection: TerminalOwner, conversation: string): string {
  return join(connection.profile, "brain", conversation, ".system_generated/logs/transcript_full.jsonl");
}

/** AGY's own record of the chat as it is now; none when AGY has not begun one. */
function chatRows(connection: TerminalOwner): readonly JsonRecord[] {
  const owner = connection.currentOwner() ?? "";
  if (owner === "") {
    return [];
  }
  return ownerRows(recordPath(connection, owner)) ?? [];
}

type Stop = Pick<AgyHookRun, "termination" | "failure">;
/** Passes on what is new in AGY's own record of the chat, and the end of an answer when AGY's Stop says it ended. */
function readTranscript(connection: TerminalOwner, stop?: Stop): readonly JsonRecord[] | undefined {
  const owner = connection.currentOwner();
  if (!(owner !== undefined && owner !== "")) {
    return;
  }
  const path = recordPath(connection, owner);
  const rows = ownerRows(path);
  if (!rows) {
    return;
  }
  connection.transcriptWatch ??= watchOwner(path, () => connection.reread());
  for (const row of rows.slice(connection.cursor)) {
    rootRow(connection, row, owner);
    ownNews(connection, rows, row);
    inputAddress(connection, rows, row);
    observeTask(connection, row, owner);
    connection.cursor += 1;
  }
  if (stop !== undefined) {
    endAnswer(connection, rows, stop);
  }
  streamAnswer(connection, rows);
  return rows;
}

/** AGY's Stop ends the newest input it has read, and what it said to that is in its record by then. */
function endAnswer(connection: TerminalOwner, rows: readonly JsonRecord[], stop: Stop): void {
  const { termination } = stop;
  const step = rows.findLast(opensAnswer)?.step_index;
  if (typeof step !== "number") {
    return;
  }
  const id = connection.outputIds.get(step);
  connection.outputIds.delete(step);
  if (id === undefined) {
    connection.log("unaddressed Stop");
    return;
  }
  const isCompaction =
    termination === "custom_hook" && isShortened(rows, step, connection.keyboard.ui.labels.compact);
  if (isCompaction) {
    finishReply(connection, id, { response: "", model: undefined, step, source: "compaction" }, true);
  } else if (termination === "cancelled" || termination === "custom_hook" || termination === "failed") {
    // A hook that refused the prompt ends the turn with its words, as Claude Code shows a refusal.
    let refusal: string | undefined;
    if (termination === "custom_hook") {
      refusal = hookRefusal(rows, step);
    }
    finishStop(connection, id, { termination, failure: stop.failure, refusal });
  } else {
    const said = plannerEnd(rows, step) ?? { response: "", model: undefined, step };
    finishReply(connection, id, { ...said, source: "stop_and_planner" }, true);
  }
}
function finishStop(
  connection: TerminalOwner,
  id: string,
  {
    termination,
    failure,
    refusal,
  }: {
    termination: "cancelled" | "custom_hook" | "failed";
    failure?: string | undefined;
    refusal?: string | undefined;
  },
): void {
  let status: "interrupted" | "stopped" | "failed" = "failed";
  if (termination === "cancelled") {
    status = "interrupted";
  }
  if (termination === "custom_hook") {
    status = "stopped";
  }
  endLive(connection);
  let error: string | undefined = refusal;
  if (failure !== undefined) {
    error = failureWords(connection, failure);
  }
  const result = { termination, source: "native_stop", ...(error !== undefined && { error }) };
  connection.observe({ kind: "terminal", id, status, isIdle: true, result });
}

/** AGY puts where it failed and the service's code before what it says to a person, which is all that is told. */
function failureWords({ keyboard }: TerminalOwner, failure: string): string {
  return keyboard.ui.patterns.failure.exec(failure)?.groups?.words ?? failure;
}

function disconnectReplies(connection: TerminalOwner): void {
  const owner = connection.currentOwner();
  endLive(connection);
  if (owner === undefined || owner === "") {
    return;
  }
  for (const row of ownerRows(recordPath(connection, owner)) ?? []) {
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

export { chatRows, disconnectReplies, readTranscript };
