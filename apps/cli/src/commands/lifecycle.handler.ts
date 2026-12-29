import { type ClientFailure, refusedFailure } from "@seatd/client/client-failure";
import type { SeatdClient } from "@seatd/client/seatd-client";
import { ERROR_CODE } from "@seatd/protocol/error-codes";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import type {
  DeclareResult,
  RecoverResult,
  StartResult,
  UndeclareResult,
} from "@seatd/protocol/verb-results-lifecycle";
import type { KillResult } from "@seatd/protocol/verb-results-seat-input";
import type { CliEnvironment } from "../cli/cli-environment.types.ts";
import type { CommandContext } from "../cli/command-context.types.ts";
import type { CommandOf } from "../cli/command-line.policy.ts";
import { type CliFailure, EXIT_CODE } from "../cli/exit-codes.policy.ts";
import { connectToDaemon } from "../cli/fleet-connection.adapter.ts";
import {
  printErr,
  type ReportContext,
  reportFailure,
  reportOutcome,
  type View,
  viewOf,
} from "../cli/report.service.ts";
import { startSpinner } from "../cli/spinner.service.ts";
import {
  declareWire,
  recoverWire,
  startedWire,
  stoppedWire,
  undeclareWire,
} from "../cli/wire-json.policy.ts";
import {
  declaredBlock,
  type LifecycleVerb,
  startedBlock,
  stoppedBlock,
  undeclaredBlock,
} from "../views/lifecycle-view.policy.ts";
import { recoveredBlock } from "../views/recover-view.policy.ts";
import { cancelProgram, programIdsOf } from "./program-calls.service.ts";
import { type StopAnswer, stopAcrossRestart } from "./stop-across-restart.service.ts";

/** How a seat spawned from its declaration is shown: the wire's object, and its line and facts. */
function startedView(verb: LifecycleVerb, context: CommandContext): (result: StartResult) => View {
  return (result: StartResult): View =>
    viewOf({
      wire: startedWire(result),
      out: startedBlock({ verb, result, look: context.report.looks.out }),
    });
}

/**
 * A stop a daemon took and went away before answering, whose seat the next daemon does not know: it was stopped, so
 * the stop succeeds, and says how it knows. The wire adds `confirmed: false`, since no daemon said `killed`.
 */
function reportStoppedUnanswered(seat: string, run: StopRun): number {
  const { report, environment } = run;
  if (!report.isJson) {
    printErr(
      environment.output,
      `seatd went away with the stop of ${seat} before answering, and the next seatd does not know the seat, so the stop ran`,
    );
  }
  const result: KillResult = { isKilled: true };
  return reportOutcome(report, {
    outcome: { ok: true, value: result },
    view: () =>
      viewOf({
        wire: { ...stoppedWire(result), confirmed: false },
        out: stoppedBlock({ seat, result, look: report.looks.out }),
      }),
  });
}

/** `declare`: stores the seat's declaration. A live seat keeps running. */
export async function declareCommand(
  command: CommandOf<"declare">,
  context: CommandContext,
): Promise<number> {
  const outcome = await context.client.declare(command.request);
  return reportOutcome(context.report, {
    outcome,
    view: (result: DeclareResult) =>
      viewOf({ wire: declareWire(result), out: declaredBlock(result, context.report.looks.out) }),
  });
}

/** `undeclare`: deletes the declaration. A live seat keeps running. */
export async function undeclareCommand(
  command: CommandOf<"undeclare">,
  context: CommandContext,
): Promise<number> {
  const outcome = await context.client.undeclare(command.seat);
  return reportOutcome(context.report, {
    outcome,
    view: (result: UndeclareResult) =>
      viewOf({ wire: undeclareWire(result), out: undeclaredBlock(result, context.report.looks.out) }),
  });
}

/** `start`: spawns the seat from its declaration, storing any fields given here first. */
export async function startCommand(command: CommandOf<"start">, context: CommandContext): Promise<number> {
  const outcome = await context.client.start(command.request);
  return reportOutcome(context.report, {
    outcome,
    view: startedView("started", context),
  });
}

/**
 * The stop on one connection: the seat's, or the cancel of the program run that has the name when no seat does. A
 * failure to read the runs came before anything was stopped.
 */
async function sendStop(client: SeatdClient, command: CommandOf<"stop">): Promise<StopAnswer> {
  if (command.episodeLabel !== undefined) {
    return { outcome: await client.kill(command.seat, command.episodeLabel), wasSent: true };
  }
  const seat = await client.stop(command.seat);
  const isUnknown = !seat.ok && seat.error.kind === "refused" && seat.error.error === ERROR_CODE.unknownSeat;
  if (!(isUnknown && client.hasCapability("program-control-v1"))) {
    return { outcome: seat, wasSent: true };
  }
  const identity = await client.whoami();
  if (!identity.ok) {
    if (identity.error.kind === "refused") {
      return { outcome: seat, wasSent: true };
    }
    return { outcome: identity, wasSent: false };
  }
  const programs = await programIdsOf(client);
  if (!programs.ok) {
    const { kind, reason } = programs.error;
    if (kind !== "refused") {
      return { outcome: programs, wasSent: false };
    }
    const unread = `no seat is named ${command.seat}, and the program runs could not be read: ${reason}`;
    return { outcome: err(refusedFailure(ERROR_CODE.backendDenied, unread)), wasSent: false };
  }
  if (!programs.value.includes(command.seat)) {
    return { outcome: seat, wasSent: true };
  }
  const cancelled = await cancelProgram(client, command.seat);
  if (!cancelled.ok) {
    return { outcome: cancelled, wasSent: true };
  }
  return { outcome: ok({ isKilled: true }), wasSent: true };
}

/** What `stop` is given: it opens its own connections, since it may have to wait for the next daemon. */
export interface StopRun {
  readonly report: ReportContext;
  readonly environment: CliEnvironment;
  readonly rootFlag: string | undefined;
}

/**
 * `stop`: kills the seat. A declared seat with nothing running answers that it was not killed, which is
 * reported as not running and is not a failure; a name the daemon has never heard of is an unknown seat.
 * A stop issued while the daemon alone restarts waits for the next one and is answered there, since the
 * seat runs on in the terminal holder (`stop-across-restart.service.ts`).
 */
export async function stopCommand(command: CommandOf<"stop">, run: StopRun): Promise<number> {
  const { report, environment, rootFlag } = run;
  const ended = await stopAcrossRestart({
    seat: command.seat,
    connect: () => connectToDaemon({ env: environment.env, rootFlag }),
    send: (client: SeatdClient) => sendStop(client, command),
    onWait: (failure: CliFailure): void => {
      if (!report.isJson) {
        printErr(
          environment.output,
          `seatd did not take the stop yet (${failure.reason}); waiting for it, or for the next daemon, to answer`,
        );
      }
    },
    edges: { now: () => performance.now(), sleep: (milliseconds: number) => Bun.sleep(milliseconds) },
  });
  if (ended.kind === "failed") {
    return reportFailure(report, { failure: ended.failure });
  }
  if (ended.kind === "stoppedUnanswered") {
    return reportStoppedUnanswered(command.seat, run);
  }
  return reportOutcome(report, {
    outcome: ended.outcome,
    view: (result: KillResult) =>
      viewOf({
        wire: stoppedWire(result),
        out: stoppedBlock({ seat: command.seat, result, look: report.looks.out }),
      }),
  });
}

/** `resume`: spawns the seat with its provider's resume arguments. */
export async function resumeCommand(command: CommandOf<"resume">, context: CommandContext): Promise<number> {
  const outcome = await context.client.resume(command.seat, command.sessionId);
  return reportOutcome(context.report, {
    outcome,
    view: startedView("resumed", context),
  });
}

/** `restart`: stops the seat if it is live, then spawns it with resume arguments. */
export async function restartCommand(
  command: CommandOf<"restart">,
  context: CommandContext,
): Promise<number> {
  const outcome = await context.client.restart(command.seat, command.sessionId);
  return reportOutcome(context.report, {
    outcome,
    view: startedView("restarted", context),
  });
}

/**
 * `recover`: spawns fresh every declared seat that is not live. One seat's failure never stops the rest,
 * so both lists are printed either way, but a recovery with any failed seat exits 4, the class of a spawn
 * the daemon refused (docs/cli-reference.md §7), so a script reading only the exit code sees it.
 */
export async function recoverCommand(context: CommandContext): Promise<number> {
  const spinner = startSpinner({
    output: context.report.output,
    look: context.report.looks.err,
    isJson: context.report.isJson,
    text: "recovering the declared seats",
    now: () => performance.now(),
  });
  let outcome: Result<RecoverResult, ClientFailure>;
  try {
    outcome = await context.client.recover();
  } finally {
    await spinner.stop();
  }
  const exitCode = reportOutcome(context.report, {
    outcome,
    view: (result: RecoverResult) =>
      viewOf({ wire: recoverWire(result), out: recoveredBlock(result, context.report.looks.out) }),
  });
  if (outcome.ok && outcome.value.failed.length > 0) {
    return EXIT_CODE.refused;
  }
  return exitCode;
}
