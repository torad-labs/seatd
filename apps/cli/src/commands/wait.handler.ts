import { assessedActivityState } from "@seatd/protocol/status-activity";
import type { StatusResult } from "@seatd/protocol/verb-results-status";
import type { CommandContext } from "../cli/command-context.types.ts";
import type { CommandOf } from "../cli/command-line.policy.ts";
import { EXIT_CODE, failureOf } from "../cli/exit-codes.policy.ts";
import { reportFailure, reportSuccess, viewOf } from "../cli/report.service.ts";
import type { WaitTargetState } from "../cli/wait-command.policy.ts";
import { statusWire } from "../cli/wire-json.policy.ts";
import { markLine } from "../style/blocks.policy.ts";
import type { Look } from "../style/look.policy.ts";
import { toned } from "../style/paint.policy.ts";
import type { Block, Line } from "../style/rich-line.types.ts";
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
 * `waiting`, `working`, `dead`) is reached or `--timeout` elapses.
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

function reportTimeout(command: CommandOf<"wait">, context: CommandContext): number {
  return reportFailure(context.report, {
    failure: {
      exitCode: EXIT_CODE.deliveryFailed,
      error: "WAIT_TIMEOUT",
      reason: `${command.seat} did not reach ${command.until.join(" or ")} within ${command.timeoutMs ?? 0}ms`,
    },
  });
}

function reportClosed(
  command: CommandOf<"wait">,
  context: CommandContext,
  detail: string | undefined,
): number {
  let reason = `connection ended while waiting on ${command.seat}`;
  if (detail !== undefined && detail.length > 0) {
    reason = `${reason}: ${detail}`;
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
  if (until.some((state) => state !== "dead")) {
    return STATUS_RECHECK_MS;
  }
  return undefined;
}

/** The exit code once the status settles the wait, or undefined while it does not. */
async function settledByStatus(
  command: CommandOf<"wait">,
  context: CommandContext,
): Promise<number | undefined> {
  const current = await context.client.status(command.seat);
  if (!current.ok) {
    return reportFailure(context.report, { failure: failureOf(current.error) });
  }
  const observed = observedStateOf(current.value);
  if (observed !== undefined && command.until.includes(observed)) {
    return reportMatched(context, { matched: observed, status: current.value });
  }
  return undefined;
}

async function waitLoop(
  command: CommandOf<"wait">,
  context: CommandContext,
  wake: { readonly pump: EventPump; readonly options: WakeOptions },
): Promise<number> {
  const first = await settledByStatus(command, context);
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
    const settled = await settledByStatus(command, context);
    if (settled !== undefined) {
      return settled;
    }
  }
  return reportClosed(command, context, wake.pump.closedReason);
}

async function waitCommand(
  command: CommandOf<"wait">,
  context: CommandContext,
  clock: WaitClock = SYSTEM_WAIT_CLOCK,
): Promise<number> {
  const subscribed = await context.client.subscribe(command.seat);
  if (!subscribed.ok) {
    return reportFailure(context.report, { failure: failureOf(subscribed.error) });
  }
  let deadlineMs: number | undefined;
  if (command.timeoutMs !== undefined) {
    deadlineMs = clock.now() + command.timeoutMs;
  }
  const pump = pumpOf(context.client.events()[Symbol.asyncIterator]());
  const options: WakeOptions = {
    clock,
    deadlineMs,
    recheckMs: recheckMsFor(command.until),
    coalesceMs: BURST_COALESCE_MS,
  };
  try {
    return await waitLoop(command, context, { pump, options });
  } finally {
    await releasePump(pump);
  }
}

export { waitCommand };
