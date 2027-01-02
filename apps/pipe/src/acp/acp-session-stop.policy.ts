import type { JsonRecord } from "./acp.types.ts";
import { controlError, controlOk } from "./acp-control-frames.policy.ts";
import { unsupportedReplyOf } from "./acp-desktop-commands.policy.ts";
import type { CommandStop } from "./acp-session-deps.types.ts";

/*
 * What Desktop is told of a `stop_task`, and what the log is told of it (`acp-session-stop.service.ts`).
 *
 * Desktop acts on the kind of reply, never on its words (read from Desktop 20.3155.1), and takes none 20 s after the
 * press for an error:
 * - success ends the row there and then, as stopped, whatever the bridge has done, until the row is listed again. It is
 *   said of every Stop that was looked into, whatever it came to: one whose task still runs is followed at once by the
 *   list of running rows, which shows the row again, and the row of a task that runs no more goes.
 * - an error leaves the row running behind one fixed notice, that the connection failed; the words below reach the log
 *   and other clients only. It is said of a request that names no row, and of a row that could not be looked up.
 * - `error_code: "unsupported_request"` is for a refusal that pressing Stop again cannot change: of a command another
 *   session of seatd-pipe holds.
 *
 * The log line says which request, which connection's row, what kind of thing owned the task and what came of it: it
 * alone tells a Stop that ended its task from one that did not. It carries no prompt, command line or message text,
 * only the request's id and the task's own id, cut to a token.
 */

/**
 * What a stop only `agy` can make did, of a subagent, a schedule it keeps or a workflow run:
 * - `stopped`: `agy` was told to end it, and then confirmed through the driver that it ended;
 * - `pending`: a subagent was told to end and still runs. It ends at its next step, or as the person chooses who is
 *   asked (`acp-subagent-end.service.ts`);
 * - `waiting`: no conversation is proven to be its own yet, and the stop is made as soon as `agy` names one on its
 *   spawn's own call. A conversation only acknowledged in the parent's transcript, or only matched by its prompt, is
 *   never cancelled on;
 * - `asked`: `agy` was asked to end what has no conversation to stop, a schedule, a workflow run or a subagent of a
 *   kind it names none for, and it had not ended when the stop's wait ran out;
 * - `gone`: it had already ended, by itself or with its `agy`.
 */
type AgyStop = "stopped" | "pending" | "waiting" | "asked" | "gone";

/**
 * What a command's Stop came to: what seatd-pipe did or found (`CommandStop`), or what the person then chose
 * (`acp-command-stop-ask.service.ts`): `left` running; or ended by whoever holds it, and not seen to have ended yet,
 * `asked` by `agy` and `interrupted` with the turn that runs it. `waiting` is one not decided yet when Desktop would
 * wait for its answer no longer.
 */
type CommandStopVerdict = CommandStop | "left" | "asked" | "interrupted" | "waiting";

/** What a `stop_task` found and did, by the kind of thing that owns the task it named. */
type StopVerdict =
  | { readonly owner: "command"; readonly outcome: CommandStopVerdict }
  | { readonly owner: "owned_schedule"; readonly outcome: "stopped" }
  | { readonly owner: "subagent" | "native_schedule" | "workflow"; readonly outcome: AgyStop }
  | { readonly owner: "none"; readonly outcome: "not_found" | "malformed" | "held_elsewhere" | "unread" };

type StopReplyKind = "ok" | "error" | "unsupported_request";

interface StopReply {
  readonly kind: StopReplyKind;
  readonly frame: JsonRecord;
}

/** The longest id a log line carries. */
const TOKEN_LIMIT = 96;

/**
 * How long (ms) a command seen gone after the fact is left for `agy` to report that command's own outcome, before
 * its row ends as stopped: a stop's late watch, and the watch of a command whose turn was interrupted.
 */
const STOP_SETTLE_MS = 1000;

/** Why a Stop could not be looked into, and nothing for one that was; `named` is the row Desktop named. */
function refusalOf({ outcome }: StopVerdict, named: string): string | undefined {
  if (outcome === "malformed") {
    return "stop_task: task_id must be a string";
  }
  if (outcome === "held_elsewhere") {
    return (
      `stop_task: unknown: task ${named} was started by another session of seatd-pipe, which this one could not ` +
      "be matched to, so its state could not be verified and nothing was stopped"
    );
  }
  if (outcome === "unread") {
    // A record that could not be read is no evidence that the task is not there.
    return `stop_task: task ${named} could not be looked up just now, so nothing was stopped; try again`;
  }
  return undefined;
}

/** Desktop's answer to a `stop_task`: success for one that was looked into, and otherwise why it was not. */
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
