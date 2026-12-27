import type { EpisodeEnd, SeatExit, SeatLifecycleEvent } from "./seat.types.ts";

/** 128 + SIGKILL: how a wrapper reports a SIGKILLed child, such as an agent under a seat shell. */
const SIGKILL_MASKED_EXIT_CODE = 137;

/** A nonzero clean exit this soon after launch is a launch failure, not a natural ending. */
const BIRTH_WINDOW_MS = 2000;

function describeExit(exit: SeatExit): string {
  return `exitCode=${exit.code ?? "none"} signal=${exit.signal ?? "none"}`;
}

/** How a seat's exit is stamped, and the cause journaled beside a truncation or a launch failure. */
export interface ExitClassification {
  readonly reason: EpisodeEnd;
  readonly cause: string | undefined;
}

/**
 * A seat's event as this host's containment reads it, given the caps it holds (`ContainmentCapabilities.enforcedCaps`):
 * a process exit learns whether a memory cap is held on a seat, which a SIGKILL is suspected of. The classification
 * itself does not change.
 */
export function exitOnThisHost(
  event: SeatLifecycleEvent,
  capabilities: { readonly enforcedCaps: readonly string[] },
): SeatLifecycleEvent {
  if (event.kind !== "processExited") {
    return event;
  }
  return { ...event, isMemoryCapHeld: capabilities.enforcedCaps.includes("memoryMax") };
}

/**
 * Classifies a seat's exit (`events/SeatExitTruncation.kt:64-81`). A SIGKILL, direct or masked as
 * exit 137, is a fault truncation, because the containment ending a seat for memory lands that way. Any other signal is
 * `signaled`. A nonzero exit inside the 2 s launch window is `spawnFailed`. Everything else is
 * `natural`, whatever its code. `uptimeMs` undefined means unknown, and skips the launch window. Where no memory cap is
 * held, a SIGKILL's cause says so.
 */
export function classifySeatExit(
  exit: SeatExit,
  context: { readonly uptimeMs: number | undefined; readonly isMemoryCapHeld?: boolean | undefined },
): ExitClassification {
  const { uptimeMs } = context;
  const isSigkill =
    exit.signal === "SIGKILL" || (exit.signal === undefined && exit.code === SIGKILL_MASKED_EXIT_CODE);
  if (isSigkill) {
    // Where no memory cap is held (macOS, milestone 10), no containment ends a seat for memory.
    let suspect = "oom-kill suspected under seat memory caps";
    if (context.isMemoryCapHeld === false) {
      suspect = "no seat memory cap is held on this host; the host or another process ended it";
    }
    return {
      reason: "faultTruncated",
      cause: `sigkill: ${suspect}; journal evidence unavailable — failing toward fault_truncated; ${describeExit(exit)}`,
    };
  }
  if (exit.signal !== undefined) {
    return { reason: "signaled", cause: undefined };
  }
  const { code } = exit;
  if (uptimeMs !== undefined && code !== undefined && code !== 0 && uptimeMs < BIRTH_WINDOW_MS) {
    return {
      reason: "spawnFailed",
      cause:
        "birth-death: nonzero exit inside the launch window " +
        `(exitCode=${code} uptimeMs=${Math.trunc(uptimeMs)}) — scope-wrapper/provider launch-failure class`,
    };
  }
  return { reason: "natural", cause: undefined };
}
