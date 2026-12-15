import { raceWithTimeout, runUntilDone, type TimeoutOutcome } from "./pipe-stream-drain.service.ts";

/*
 * How long the launcher keeps following one output stream of a child that has exited. The stream is given up
 * when the launcher has waited `graceMs` in all for more of it, or when more of it arrived after the exit than
 * any pipe could have held at the exit, which only a descendant that is still writing can cause.
 *
 * Waiting is counted in short ticks, and a tick counts as its own length however late it fires. Forwarding to
 * the caller's stderr is a synchronous write: while it is blocked on a slow caller the whole loop stands still.
 * When it returns, input that arrived meanwhile is delivered before the timers that came due, so a hold of any
 * length never counts as more than one tick of silence, and never gives up input that is already there.
 */

const TICK_MS = 100;
const MEBIBYTE = 1_048_576;
const POST_EXIT_MEBIBYTES = 16;
const POST_EXIT_BYTES: number = POST_EXIT_MEBIBYTES * MEBIBYTE;

interface ExitPatience {
  waitedMs: number;
  bytes: number;
}

function createExitPatience(): ExitPatience {
  return { waitedMs: 0, bytes: 0 };
}

/** True once a descendant has kept writing far past anything that was waiting when the child exited. */
function hasForwardedEnough(patience: ExitPatience): boolean {
  return patience.bytes > POST_EXIT_BYTES;
}

/**
 * The read's result, or a timeout once waiting for it is no longer justified. Every call waits through at
 * least one tick, so input that is already there is never given up on, however much of the grace earlier
 * reads spent.
 */
async function readPatiently<Value>(
  pending: Promise<Value>,
  patience: ExitPatience,
  graceMs: number,
): Promise<TimeoutOutcome<Value>> {
  let result: TimeoutOutcome<Value> = { kind: "timeout" };
  await runUntilDone(undefined, async () => {
    const outcome = await raceWithTimeout(pending, TICK_MS);
    if (outcome.kind === "value") {
      result = outcome;
      return { kind: "done" };
    }
    patience.waitedMs += TICK_MS;
    if (patience.waitedMs >= graceMs) {
      return { kind: "done" };
    }
    return { kind: "continue", next: undefined };
  });
  return result;
}

export type { ExitPatience };
export { createExitPatience, hasForwardedEnough, readPatiently };
