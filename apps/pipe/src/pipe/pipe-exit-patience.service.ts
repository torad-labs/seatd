import { raceWithTimeout, runUntilDone, type TimeoutOutcome } from "./pipe-stream-drain.service.ts";

/*
 * How long the launcher keeps following one output stream of a child that has exited. The stream is given up
 * when the launcher has waited `graceMs` in all for more of it, or when more of it arrived after the exit than
 * any pipe could have held at the exit, which only a descendant that is still writing can cause.
 *
 * Waiting is counted in short ticks, and only a tick that fires on time counts. The launcher's own writes to a
 * pipe are synchronous: while one is blocked on a slow caller the whole loop stands still, and when it returns,
 * timers run before input that was already waiting is delivered. A tick that fires late therefore shows only
 * that the loop was held, never that the stream was silent.
 */

const TICK_MS = 100;
const LATE_TICK_MS: number = 2 * TICK_MS;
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
 * least one tick that fired on time, so input that is already there is never given up on, however much of the
 * grace earlier reads spent.
 */
async function readPatiently<Value>(
  pending: Promise<Value>,
  patience: ExitPatience,
  graceMs: number,
): Promise<TimeoutOutcome<Value>> {
  let result: TimeoutOutcome<Value> = { kind: "timeout" };
  await runUntilDone(undefined, async () => {
    const started = performance.now();
    const outcome = await raceWithTimeout(pending, TICK_MS);
    if (outcome.kind === "value") {
      result = outcome;
      return { kind: "done" };
    }
    if (performance.now() - started >= LATE_TICK_MS) {
      return { kind: "continue", next: undefined };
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
