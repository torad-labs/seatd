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
 * - `error_code: "unsupported_request"` is for a refusal that pressing Stop again cannot change: of a command another
 *   session of seatd-pipe holds. Every other one carries no code, so no client learns from it that Stop is not offered:
 *   a later Stop may find the command gone, or asks the person again what is to happen to it.
 *
 * The log line says which request, which connection's row, what kind of thing owned the task and what came of it. It
 * carries no prompt, command line or message text: only the request's id and the task's own id, cut to a token.
 */

/**
 * What a stop only `agy` can make did, of a subagent, a schedule it keeps or a workflow run:
 * - `stopped`: `agy` was told to end it, and then confirmed through the driver that it ended;
 * - `pending`: `agy` was told to end it, and had not confirmed its end when the stop's wait ran out;
 * - `waiting`: no conversation is proven to be its own yet, and the stop is made as soon as `agy` names one on its
 *   spawn's own call. A conversation only acknowledged in the parent's transcript, or only matched by its prompt, is
 *   never cancelled on;
 * - `asked`: `agy` was asked to end what has no conversation to stop, a schedule, a workflow run or a subagent of a
 *   kind it names none for, and it had not ended when the stop's wait ran out;
 * - `unsent`: `agy` runs no subagent in its conversation, so it was told nothing;
 * - `gone`: it had already ended, by itself.
 */
type AgyStop = "stopped" | "pending" | "waiting" | "asked" | "unsent" | "gone";

/**
 * What a command's Stop came to: what seatd-pipe did or found (`CommandStop`), or what the person then chose
 * (`acp-command-stop-ask.service.ts`): `left` running; or ended by whoever holds it, and not seen to have ended yet,
 * `asked` by `agy` and `interrupted` with the turn that runs it.
 */
type CommandStopVerdict = CommandStop | "left" | "asked" | "interrupted";

/** What a `stop_task` found and did, by the kind of thing that owns the task it named. */
type StopVerdict =
  | {
      readonly owner: "command";
      readonly outcome: CommandStopVerdict;
      readonly isRetired?: boolean;
    }
  | { readonly owner: "owned_schedule"; readonly outcome: "stopped" }
  | { readonly owner: "subagent" | "native_schedule" | "workflow"; readonly outcome: AgyStop }
  | { readonly owner: "none"; readonly outcome: "not_found" | "malformed" | "held_elsewhere" | "unread" };

type StopReplyKind = "ok" | "error" | "unsupported_request";

interface StopReply {
  readonly kind: StopReplyKind;
  readonly frame: JsonRecord;
}

const ASKED_AGAIN = "press Stop again to choose what happens to it";
const AGY_ASKED = "stop_task: Gemini was asked to end it, and it stays listed until it has ended";

/** Why a command stop ended nothing, by what it found or what the person chose; nothing is said of one that ended it. */
const COMMAND_NOT_STOPPED: Readonly<Record<CommandStopVerdict, string | undefined>> = {
  stopped: undefined,
  pending: `stop_task: the command was asked to end and has not exited yet; ${ASKED_AGAIN}`,
  uncertain:
    "stop_task: it is not known whether this command was asked to end before, so nothing was sent now; " +
    ASKED_AGAIN,
  none: "stop_task: the command is no longer running",
  ambiguous: `stop_task: more than one command could belong to this task, so nothing was stopped; ${ASKED_AGAIN}`,
  unidentified: `stop_task: seatd-pipe could not identify this command's launch, so nothing was stopped; ${ASKED_AGAIN}`,
  unverified:
    "stop_task: seatd-pipe could not verify which processes are this command's, so nothing was stopped; " +
    ASKED_AGAIN,
  unversioned: `stop_task: this command's launch was recorded by an older build, so nothing was stopped; ${ASKED_AGAIN}`,
  left: "stop_task: the command was left running, as the user chose",
  asked: AGY_ASKED,
  interrupted: "stop_task: the turn that runs the command was stopped, and the command ends with it",
};

/** Why a stop only `agy` can make ended nothing, by how far it got; nothing is said of one that ended it. */
const STOP_BY_AGY_UNMADE: Readonly<Record<AgyStop, string | undefined>> = {
  stopped: undefined,
  pending:
    "stop_task: the subagent's cancellation was requested and agy has not confirmed its end yet, " +
    "so it stays listed until it ends",
  waiting: "stop_task: agy has not named this subagent yet, and it is stopped as soon as agy does",
  asked: AGY_ASKED,
  unsent: "stop_task: agy runs no such subagent just now, so nothing was stopped",
  gone: "stop_task: the subagent is no longer running",
};

/** The longest id a log line carries. */
const TOKEN_LIMIT = 96;

/**
 * How long (ms) a command seen gone after the fact is left for `agy` to report that command's own outcome, before
 * its row ends as stopped: a stop's late watch, and the watch of a command whose turn was interrupted.
 */
const STOP_SETTLE_MS = 1000;

/**
 * What an unmade or unfinished stop says, and nothing for a task that has ended; `named` is the task, or the row
 * Desktop named when there is no task.
 */
function refusalOf(verdict: StopVerdict, named: string): string | undefined {
  if (verdict.owner === "command") {
    if (verdict.outcome === "pending" && verdict.isRetired === true) {
      return "stop_task: the command was asked to end, and its exit was not seen";
    }
    return COMMAND_NOT_STOPPED[verdict.outcome];
  }
  if (verdict.owner === "owned_schedule") {
    return undefined;
  }
  if (verdict.owner !== "none") {
    return STOP_BY_AGY_UNMADE[verdict.outcome];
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
  if (verdict.outcome === "held_elsewhere") {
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

export type { AgyStop, CommandStopVerdict, StopVerdict };
export { STOP_SETTLE_MS, stopDiagnosticOf, stopReplyOf };
