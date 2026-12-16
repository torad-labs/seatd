import type { ClientFailure } from "@seatd/client/client-failure";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import {
  CAPACITY_WAIT_CAPABILITY,
  CAPACITY_WAIT_VERB,
  type CapacityWaitResult,
} from "@seatd/protocol/verb-capacity-wait";
import type { CommandContext } from "../cli/command-context.types.ts";
import { type CliFailure, EXIT_CODE, failureOf } from "../cli/exit-codes.policy.ts";
import { reportFailure, reportSuccess, viewOf } from "../cli/report.service.ts";
import type { CapacityWaitCommand } from "../cli/wait-command.policy.ts";
import { markLine } from "../style/blocks.policy.ts";
import { toned } from "../style/paint.policy.ts";
import type { Block } from "../style/rich-line.types.ts";

/*
 * `seatd wait --capacity`: returns once a spawn would be admitted, so a caller refused at the seat ceiling waits for a
 * slot instead of retrying on a timer. The daemon answers it, by its own admission test, at once or when a slot opens;
 * this asks in rounds, each well inside the connection's reply timeout, until a slot opens or `--timeout` has passed in
 * rounds the daemon held it. A hint, not a reservation: the next spawn decides.
 */

/** The longest one round asks the daemon to hold it, well inside the connection's reply timeout. */
const ROUND_MS = 60_000;

/** The error a daemon that went away gets, at the start or while waiting. */
const DAEMON_LOST = "DAEMON_LOST";

/** How a run of rounds stands: how long is left of `--timeout`, if one was given, and whether any round held it. */
interface Rounds {
  readonly remainingMs: number | undefined;
  readonly hasWaited: boolean;
}

/** What `--json` prints under `result`: the daemon's count, and whether the caller was held for a slot. */
function capacityWire(result: CapacityWaitResult, hasWaited: boolean): JsonObject {
  return {
    capacity: {
      state: result.state,
      occupied: result.occupied,
      survivors: result.survivors,
      maxSeats: result.maxSeats,
      waited: hasWaited,
    },
  };
}

/** "N/M seats occupied", and the previous run's scopes that hold slots too, when there are any. */
function occupancyText(result: CapacityWaitResult): string {
  const occupied = `${result.occupied}/${result.maxSeats} seats occupied`;
  if (result.survivors === 0) {
    return occupied;
  }
  return `${occupied} + ${result.survivors} prior-generation scope(s)`;
}

function availableBlock(context: CommandContext, result: CapacityWaitResult): Block {
  return [
    markLine({
      look: context.report.looks.out,
      isDone: true,
      text: ["a seat slot is open ", toned("dim", `(${occupancyText(result)})`)],
    }),
  ];
}

/** The daemon went away, or the connection to it ended, so no answer will come. */
function daemonLostFailure(failure: ClientFailure): CliFailure {
  if (failure.kind === "transport" || failure.kind === "closed") {
    return {
      exitCode: EXIT_CODE.refused,
      error: DAEMON_LOST,
      reason: `the connection to the daemon ended while waiting for a seat slot: ${failure.reason}`,
    };
  }
  return failureOf(failure);
}

function reportTimeout(
  context: CommandContext,
  input: { readonly command: CapacityWaitCommand; readonly result: CapacityWaitResult },
): number {
  const { command, result } = input;
  return reportFailure(context.report, {
    failure: {
      exitCode: EXIT_CODE.deliveryFailed,
      error: "WAIT_TIMEOUT",
      reason: `no seat slot opened within ${command.timeoutMs ?? 0}ms: ${occupancyText(result)}`,
    },
    result: capacityWire(result, true),
  });
}

/** Asks the daemon for one round, then answers, or asks for the next round with what is left of the timeout. */
async function waitRound(
  context: CommandContext,
  command: CapacityWaitCommand,
  rounds: Rounds,
): Promise<number> {
  const roundMs = Math.min(ROUND_MS, rounds.remainingMs ?? ROUND_MS);
  const answered = await context.client.call("waitCapacity", {
    args: { timeoutMs: roundMs },
    read: CAPACITY_WAIT_VERB.readResult,
  });
  if (!answered.ok) {
    return reportFailure(context.report, { failure: daemonLostFailure(answered.error) });
  }
  const result = answered.value;
  const hasWaited = rounds.hasWaited || result.hasWaited;
  if (result.state === "available") {
    return reportSuccess(
      context.report,
      viewOf({ wire: capacityWire(result, hasWaited), out: availableBlock(context, result) }),
    );
  }
  if (!result.hasWaited) {
    // A state this build does not know, answered without holding it: asking again would only spin.
    return reportFailure(context.report, {
      failure: {
        exitCode: EXIT_CODE.refused,
        error: "PROTOCOL",
        reason: `the daemon answered ${result.state} at once`,
      },
      result: capacityWire(result, hasWaited),
    });
  }
  // The daemon held this round to its end with no slot open. Time is counted by the rounds it held, so the timeout
  // is the daemon's own and never the two clocks' difference.
  if (rounds.remainingMs !== undefined && rounds.remainingMs <= roundMs) {
    return reportTimeout(context, { command, result });
  }
  let remainingMs: number | undefined;
  if (rounds.remainingMs !== undefined) {
    remainingMs = rounds.remainingMs - roundMs;
  }
  return await waitRound(context, command, { remainingMs, hasWaited: true });
}

/** `wait --capacity`: refused UNSUPPORTED, sending nothing, by a daemon whose hello does not offer it. */
async function capacityWaitCommand(command: CapacityWaitCommand, context: CommandContext): Promise<number> {
  if (!context.client.hasCapability(CAPACITY_WAIT_CAPABILITY)) {
    return reportFailure(context.report, {
      failure: {
        exitCode: EXIT_CODE.refused,
        error: "UNSUPPORTED",
        reason: `the daemon does not advertise ${CAPACITY_WAIT_CAPABILITY}; a newer daemon answers wait --capacity`,
      },
    });
  }
  return await waitRound(context, command, { remainingMs: command.timeoutMs, hasWaited: false });
}

/** A daemon that could not be reached at the start is one a capacity wait reports lost, as it does one mid-wait. */
function daemonLostAtStart(failure: CliFailure): CliFailure {
  if (failure.error !== "UNREACHABLE") {
    return failure;
  }
  return { ...failure, error: DAEMON_LOST };
}

export { capacityWaitCommand, daemonLostAtStart };
