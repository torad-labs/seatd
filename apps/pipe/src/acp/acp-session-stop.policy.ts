import type { JsonRecord } from "./acp.types.ts";
import { controlError, controlOk } from "./acp-control-frames.policy.ts";
import { unsupportedReplyOf } from "./acp-desktop-commands.policy.ts";
import type { CommandStop } from "./acp-session-deps.types.ts";

/*
 * What Desktop is told of a `stop_task`, and what the log is told of it (`acp-session-stop.service.ts`).
 *
 * Desktop acts on the kind of reply, never on its words (read from Desktop 19.9903.1):
 * - success ends the row there and then, as stopped, whatever the bridge has done. So success is said only of a task
 *   whose end was seen or told, and never of a stop that was only asked for.
 * - an error leaves the row running behind one fixed notice; the words below reach the log and other clients only.
 * - `error_code: "unsupported_request"` is for a refusal that pressing Stop again cannot change: a schedule `agy`
 *   keeps and offers no cancel for, a workflow run, a command whose processes the host would not let seatd-pipe tell apart, one
 *   whose launch another build recorded, and one another session of seatd-pipe holds.
 *   A refusal that a later Stop may not meet (the command had not exited yet, the subagent's conversation was not
 *   known yet, two commands claimed the task) carries no code, so no client learns from it that Stop is not offered.
 *
 * The log line says which request, which connection's row, what kind of thing owned the task and what came of it. It
 * carries no prompt, command line or message text: only the request's id and the task's own id, cut to a token.
 */

/**
 * What stopping a subagent did:
 * - `stopped`: its cancel reached `agy`, and `agy` then confirmed over ACP that the subagent ended;
 * - `pending`: its cancel reached `agy`, and `agy` had not confirmed its end when the stop's wait ran out;
 * - `undelivered`: its cancel had not reached `agy` when the stop's wait ran out: `agy` was not reading, and
 *   nothing says whether it ever will;
 * - `unnamed`: no conversation is proven to be its own, so there was nothing to send a cancel to. `agy` has named
 *   none on its spawn's own call; a conversation only acknowledged in the parent's transcript, or only matched by
 *   its prompt, is never cancelled on;
 * - `unsent`: its cancel could not be written to `agy`;
 * - `gone`: it ended while its cancel was being written, by itself.
 */
type SubagentStop = "stopped" | "pending" | "undelivered" | "unnamed" | "unsent" | "gone";

/** What a `stop_task` found and did, by the kind of thing that owns the task it named. */
type StopVerdict =
  | {
      readonly owner: "command";
      readonly outcome: CommandStop;
      readonly isRetired?: boolean;
      readonly isListed?: boolean;
    }
  | { readonly owner: "subagent"; readonly outcome: SubagentStop }
  | { readonly owner: "owned_schedule"; readonly outcome: "stopped" }
  | { readonly owner: "native_schedule" | "workflow"; readonly outcome: "uncancellable" }
  | { readonly owner: "none"; readonly outcome: "not_found" | "malformed" | "held_elsewhere" | "unread" };

type StopReplyKind = "ok" | "error" | "unsupported_request";

interface StopReply {
  readonly kind: StopReplyKind;
  readonly frame: JsonRecord;
}

/** Why a command stop ended nothing, by what it found; nothing is said of one that ended it. */
const COMMAND_NOT_STOPPED: Readonly<Record<CommandStop, string | undefined>> = {
  stopped: undefined,
  pending:
    "stop_task: the command was sent SIGTERM and has not exited yet, so it stays listed until it ends; " +
    "seatd-pipe does not force it",
  uncertain:
    "stop_task: it is not known whether SIGTERM was sent to this command before, so nothing was sent now; " +
    "the command stays listed until it ends, and seatd-pipe does not force it",
  none: "stop_task: the command is no longer running",
  ambiguous: "stop_task: more than one command could belong to this task, so nothing was stopped",
  unidentified: "stop_task: seatd-pipe could not identify this command's launch, so nothing was stopped",
  unverified:
    "stop_task: seatd-pipe could not verify which processes are this command's, so nothing was stopped",
  unversioned: "stop_task: unknown, record from an older build, so nothing was stopped",
};

/** Why a subagent stop ended nothing, by how far it got; nothing is said of one that ended it. */
const SUBAGENT_NOT_STOPPED: Readonly<Record<SubagentStop, string | undefined>> = {
  stopped: undefined,
  pending:
    "stop_task: the subagent's cancellation was requested and agy has not confirmed its end yet, " +
    "so it stays listed until it ends",
  undelivered:
    "stop_task: the subagent's cancellation could not be delivered to agy in time, so its end is not " +
    "confirmed and it stays listed until it ends",
  unnamed:
    "stop_task: the subagent's conversation is not known, so it was not stopped; ask Gemini to stop it",
  unsent: "stop_task: could not send the subagent cancellation request",
  gone: "stop_task: the subagent is no longer running",
};

/** The longest id a log line carries. */
const TOKEN_LIMIT = 96;

/**
 * How long (ms) a command seen gone after the fact is left for `agy` to report that command's own outcome, before
 * its row ends as stopped: a stop's late watch, and the watch of a command whose turn was interrupted.
 */
const STOP_SETTLE_MS = 1000;

/** Whether the verdict is one no later Stop of the same row can change. */
function isPermanent(verdict: StopVerdict): boolean {
  return (
    verdict.outcome === "uncancellable" ||
    verdict.outcome === "unverified" ||
    verdict.outcome === "unversioned" ||
    verdict.outcome === "held_elsewhere"
  );
}

/** Why nothing was stopped where `agy` offers no way to stop that one thing. */
function uncancellableOf(owner: "native_schedule" | "workflow", named: string): string {
  if (owner === "workflow") {
    return `stop_task: agy cannot stop workflow run ${named} on its own; interrupt the turn or ask Gemini to stop it`;
  }
  return `stop_task: Ask Gemini to stop schedule ${named}; Seatd has no direct cancel for this agy schedule.`;
}

/**
 * What an unmade or unfinished stop says, and nothing for a task that has ended; `named` is the task, or the row
 * Desktop named when there is no task.
 */
function refusalOf(verdict: StopVerdict, named: string): string | undefined {
  if (verdict.owner === "command") {
    if (verdict.outcome === "pending") {
      if (verdict.isRetired === true) {
        return "stop_task: the command was sent SIGTERM but its exit was not seen; seatd-pipe does not force it";
      }
      if (verdict.isListed === false) {
        return (
          "stop_task: the command was sent SIGTERM and has not exited yet; " +
          "its end comes with the call's result, and seatd-pipe does not force it"
        );
      }
    }
    return COMMAND_NOT_STOPPED[verdict.outcome];
  }
  if (verdict.owner === "subagent") {
    return SUBAGENT_NOT_STOPPED[verdict.outcome];
  }
  if (verdict.owner === "owned_schedule") {
    return undefined;
  }
  if (verdict.outcome === "uncancellable") {
    return uncancellableOf(verdict.owner, named);
  }
  if (verdict.outcome === "malformed") {
    return "stop_task: task_id must be a string";
  }
  if (verdict.outcome === "held_elsewhere") {
    return (
      `stop_task: unknown: task ${named} was started by another session of seatd-pipe, which this one could not ` +
      "be matched to, so its state could not be verified and nothing was stopped"
    );
  }
  if (verdict.outcome === "unread") {
    // Not "no running task": a record that could not be read is no evidence that the task is not there.
    return `stop_task: task ${named} could not be looked up just now, so nothing was stopped; try again`;
  }
  return `stop_task: no running task ${named}`;
}

/** Desktop's answer to a `stop_task`: success only for a task that has ended, and otherwise why it has not. */
function stopReplyOf(requestId: string, verdict: StopVerdict, named: string): StopReply {
  const refusal = refusalOf(verdict, named);
  if (refusal === undefined) {
    return { kind: "ok", frame: controlOk(requestId) };
  }
  if (isPermanent(verdict)) {
    return { kind: "unsupported_request", frame: unsupportedReplyOf(requestId, refusal) };
  }
  return { kind: "error", frame: controlError(requestId, refusal) };
}

/** An id as one token of a log line: nothing that could pass for another field, or carry text of any length. */
function tokenOf(id: string | undefined): string {
  if (id === undefined || id.length === 0) {
    return "none";
  }
  return id.slice(0, TOKEN_LIMIT).replaceAll(/[^\w.:/@-]/gu, "_");
}

interface StopDiagnostic {
  /** `answered` when Desktop was replied to; `settled` when a stop that was left waiting learned what became of it. */
  readonly event: "answered" | "settled";
  readonly requestId: string;
  /** The connection whose row was named; none when no session was live. */
  readonly generation: string | undefined;
  /** The task behind the row; none when the row was not found. */
  readonly taskId: string | undefined;
  readonly owner: StopVerdict["owner"];
  readonly outcome: string;
  readonly reply?: StopReplyKind | undefined;
}

/** One line of what a `stop_task` came to, with nothing of what the task was doing or was told. */
function stopDiagnosticOf(said: StopDiagnostic): string {
  const fields = [
    `request=${tokenOf(said.requestId)}`,
    `generation=${said.generation ?? "unknown"}`,
    `task=${tokenOf(said.taskId)}`,
    `owner=${said.owner}`,
    `outcome=${said.outcome}`,
  ];
  if (said.reply !== undefined) {
    fields.push(`reply=${said.reply}`);
  }
  return `seatd-pipe: stop_task ${said.event} (${fields.join(" ")})`;
}

export type { StopVerdict, SubagentStop };
export { STOP_SETTLE_MS, stopDiagnosticOf, stopReplyOf };
