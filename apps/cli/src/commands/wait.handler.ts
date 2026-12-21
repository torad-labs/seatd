import { assessedActivityState } from "@seatd/protocol/status-activity";
import type { StatusResult } from "@seatd/protocol/verb-results-status";
import type { CommandContext } from "../cli/command-context.types.ts";
import type { ParsedCommand } from "../cli/command-line.policy.ts";
import { EXIT_CODE, failureOf } from "../cli/exit-codes.policy.ts";
import { reportFailure, reportSuccess, viewOf } from "../cli/report.service.ts";
import type { SeatWaitCommand, WaitTargetState } from "../cli/wait-command.policy.ts";
import { statusWire } from "../cli/wire-json.policy.ts";
import { markLine } from "../style/blocks.policy.ts";
import type { Look } from "../style/look.policy.ts";
import { toned } from "../style/paint.policy.ts";
import type { Block, Line } from "../style/rich-line.types.ts";
import { endedOf, isUnknownSeat, reportEnded } from "./wait-ended.service.ts";
import { noteSilence, reportSilent, type SilenceSeen } from "./wait-silence.service.ts";
import {
  type EventPump,
  pumpOf,
  releasePump,
  SYSTEM_WAIT_CLOCK,
  type WaitClock,
  type WakeOptions,
  wakeSignals,
} from "./wait-wake.service.ts";

/*
 * Event-driven `seatd wait <seat>`: subscribes to the seat's daemon events before checking `status` so no
 * transition is missed, then reads the status again on each event (a burst of output counts once), and every
 * `STATUS_RECHECK_MS` while waiting on a state that may change without an event, until a target state (`idle`,
 * `waiting`, `working`, `dead`) is reached or `--timeout` elapses. `silent` is the daemon's word, not a status read:
 * the subscription asks for it with `--silent-for`, and the seat's `silent` event, unless a `resumed` follows it in
 * the same burst, settles the wait.
 */

/** How long a quiet stream goes before the status is read again (see `recheckMsFor`). */
const STATUS_RECHECK_MS = 2500;
/** How long a burst of output is absorbed before the status is read for it. */
const BURST_COALESCE_MS = 75;
const PREVIEW_LIMIT = 120;

function observedStateOf(status: StatusResult): WaitTargetState | undefined {
  if (status.process.hasExited) {
    return "dead";
  }
  if (status.activity === undefined) {
    return undefined;
  }
  const state = assessedActivityState(status.activity);
  if (state === "idle" || state === "waiting" || state === "working" || state === "dead") {
    return state;
  }
  return undefined;
}

function waitMatchedBlock(
  status: StatusResult,
  options: { readonly matched: WaitTargetState; readonly look: Look },
): Block {
  const { matched, look } = options;
  const lines: Line[] = [
    markLine({
      look,
      isDone: true,
      text: [toned("name", status.seat), " reached ", toned("accent", matched)],
    }),
  ];
  const reply = status.lastAssistant.text.trim();
  if (reply.length > 0) {
    const singleLine = reply.replaceAll(/\s+/gu, " ");
    let snippet = singleLine;
    if (singleLine.length > PREVIEW_LIMIT) {
      snippet = `${singleLine.slice(0, PREVIEW_LIMIT)}...`;
    }
    lines.push(["  ", toned("dim", snippet)]);
  }
  return lines;
}

function reportMatched(
  context: CommandContext,
  result: { readonly matched: WaitTargetState; readonly status: StatusResult },
): number {
  return reportSuccess(
    context.report,
    viewOf({
      wire: {
        seat: result.status.seat,
        matched: result.matched,
        status: statusWire(result.status),
      },
      out: waitMatchedBlock(result.status, {
        matched: result.matched,
        look: context.report.looks.out,
      }),
    }),
  );
}

/** Start a seat wait before the connection opens, leaving the separate capacity wait unchanged. */
function timedSeatWait(command: ParsedCommand): { command: SeatWaitCommand; deadlineMs: number } | undefined {
  if (command.name !== "wait" || !("seat" in command) || command.timeoutMs === undefined) {
    return undefined;
  }
  return { command, deadlineMs: SYSTEM_WAIT_CLOCK.now() + command.timeoutMs };
}

function reportTimeout(command: SeatWaitCommand, context: Pick<CommandContext, "report">): number {
  return reportFailure(context.report, {
    failure: {
      exitCode: EXIT_CODE.deliveryFailed,
      error: "WAIT_TIMEOUT",
      reason: `${command.seat} did not reach ${command.until.join(" or ")} within ${command.timeoutMs ?? 0}ms`,
    },
  });
}

function reportClosed(command: SeatWaitCommand, context: CommandContext, detail: string | undefined): number {
  let reason = `connection ended while waiting on ${command.seat}`;
  const cause = detail ?? context.client.failure?.reason;
  if (cause !== undefined && cause.length > 0) {
    reason = `${reason}: ${cause}`;
  }
  return reportFailure(context.report, {
    failure: {
      exitCode: EXIT_CODE.refused,
      error: "UNREACHABLE",
      reason,
    },
  });
}

/**
 * Whether the status is read again on a quiet stream. Only an exit is sure to arrive as an event:
 * a process sample or a pipe transcript can change the assessment without any new terminal output.
 */
function recheckMsFor(until: readonly WaitTargetState[]): typeof STATUS_RECHECK_MS | undefined {
  if (until.some((state) => state !== "dead" && state !== "silent")) {
    return STATUS_RECHECK_MS;
  }
  return undefined;
}

/** The one budget `--timeout` gives the whole command: the clock it is read on and the instant it ends. */
interface Budget {
  readonly clock: WaitClock;
  readonly deadlineMs: number | undefined;
}

type Bounded<Value> = { readonly kind: "answered"; readonly value: Value } | { readonly kind: "timedOut" };

/**
 * `work` held to the budget. A reply that comes after the deadline is never taken, even one already queued
 * behind it, and the timer that lost is always cancelled.
 */
async function boundedBy<Value>(work: Promise<Value>, budget: Budget): Promise<Bounded<Value>> {
  const { clock, deadlineMs } = budget;
  const answered = work.then((value): Bounded<Value> => ({ kind: "answered", value }));
  if (deadlineMs === undefined) {
    return await answered;
  }
  const sleeping = clock.sleep(Math.max(0, deadlineMs - clock.now()));
  try {
    const raced = await Promise.race([
      answered,
      sleeping.done.then((): Bounded<Value> => ({ kind: "timedOut" })),
    ]);
    if (raced.kind === "answered" && clock.now() >= deadlineMs) {
      return { kind: "timedOut" };
    }
    return raced;
  } finally {
    sleeping.cancel();
  }
}

/**
 * Gives up on an exchange the deadline overtook. Protocol 1 replies in request order, so the reply still owed
 * would be read by the next call on this connection; closing it drops the reply and the subscription with it.
 */
function abandonExchange(context: CommandContext, command: SeatWaitCommand): number {
  context.client.close();
  return reportTimeout(command, context);
}

/**
 * When `subscribe` refuses with `UNKNOWN_SEAT` and the caller accepts `dead`, check `status`: a tombstone seat
 * answers its full status (`hasExited: true`), and a reaped seat (pipe, killed, evicted) answers `UNKNOWN_SEAT`
 * carrying recorded exit facts (`ended`).
 */
async function settledExitedSeat(
  command: SeatWaitCommand,
  context: CommandContext,
  budget: Budget,
): Promise<number | undefined> {
  const answer = await boundedBy(context.client.status(command.seat), budget);
  if (answer.kind === "timedOut") {
    return abandonExchange(context, command);
  }
  const current = answer.value;
  if (current.ok) {
    if (observedStateOf(current.value) === "dead") {
      return reportMatched(context, { matched: "dead", status: current.value });
    }
    return undefined;
  }
  const ended = endedOf(current.error);
  if (ended !== undefined) {
    return reportEnded(context, { seat: command.seat, ended });
  }
  if (isUnknownSeat(current.error)) {
    return undefined;
  }
  return reportFailure(context.report, { failure: failureOf(current.error) });
}

/** The exit code once the status settles the wait, or undefined while it does not. */
async function settledByStatus(
  command: SeatWaitCommand,
  context: CommandContext,
  wait: { readonly budget: Budget; readonly silence: SilenceSeen },
): Promise<number | undefined> {
  const { budget, silence } = wait;
  const answer = await boundedBy(context.client.status(command.seat), budget);
  if (answer.kind === "timedOut") {
    return abandonExchange(context, command);
  }
  const current = answer.value;
  if (!current.ok) {
    const ended = endedOf(current.error);
    if (ended !== undefined && command.until.includes("dead")) {
      return reportEnded(context, { seat: command.seat, ended });
    }
    return reportFailure(context.report, { failure: failureOf(current.error) });
  }
  const observed = observedStateOf(current.value);
  if (observed !== undefined && command.until.includes(observed)) {
    return reportMatched(context, { matched: observed, status: current.value });
  }
  if (silence.latest !== undefined && observed !== "dead") {
    return reportSilent(context, { silence: silence.latest, status: current.value });
  }
  return undefined;
}

async function waitLoop(
  command: SeatWaitCommand,
  context: CommandContext,
  wake: { readonly pump: EventPump; readonly options: WakeOptions; readonly silence: SilenceSeen },
): Promise<number> {
  const budget: Budget = { clock: wake.options.clock, deadlineMs: wake.options.deadlineMs };
  const first = await settledByStatus(command, context, { budget, silence: wake.silence });
  if (first !== undefined) {
    return first;
  }
  for await (const signal of wakeSignals(wake.pump, wake.options)) {
    if (signal === "timeout") {
      return reportTimeout(command, context);
    }
    if (signal === "closed") {
      return reportClosed(command, context, wake.pump.closedReason);
    }
    const settled = await settledByStatus(command, context, { budget, silence: wake.silence });
    if (settled !== undefined) {
      return settled;
    }
  }
  return reportClosed(command, context, wake.pump.closedReason);
}

async function waitCommand(
  command: SeatWaitCommand,
  context: CommandContext,
  clock: WaitClock = SYSTEM_WAIT_CLOCK,
): Promise<number> {
  let { deadlineMs } = context;
  if (deadlineMs === undefined && command.timeoutMs !== undefined) {
    deadlineMs = clock.now() + command.timeoutMs;
  }
  if (deadlineMs !== undefined && clock.now() >= deadlineMs) {
    return reportTimeout(command, context);
  }
  const budget: Budget = { clock, deadlineMs };
  let subscribeOptions: { readonly silentForMs: number } | undefined;
  if (command.silentForMs !== undefined) {
    subscribeOptions = { silentForMs: command.silentForMs };
  }
  const subscription = await boundedBy(context.client.subscribe(command.seat, subscribeOptions), budget);
  if (subscription.kind === "timedOut") {
    return abandonExchange(context, command);
  }
  const subscribed = subscription.value;
  if (!subscribed.ok) {
    if (isUnknownSeat(subscribed.error) && command.until.includes("dead")) {
      const exited = await settledExitedSeat(command, context, budget);
      if (exited !== undefined) {
        return exited;
      }
    }
    return reportFailure(context.report, { failure: failureOf(subscribed.error) });
  }
  const silence: SilenceSeen = { latest: undefined };
  const pump = pumpOf(noteSilence(context.client.events(), silence)[Symbol.asyncIterator]());
  const options: WakeOptions = {
    clock,
    deadlineMs,
    recheckMs: recheckMsFor(command.until),
    coalesceMs: BURST_COALESCE_MS,
  };
  try {
    return await waitLoop(command, context, { pump, options, silence });
  } finally {
    await releasePump(pump);
  }
}

export { reportTimeout, timedSeatWait, waitCommand };
