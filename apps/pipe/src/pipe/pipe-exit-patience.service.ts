import { runUntilDone, type TimeoutOutcome } from "./pipe-stream-drain.service.ts";
import { type PipeTimer, within } from "./pipe-timer.service.ts";

/*
 * How long the launcher keeps following one output stream of a child that has exited. The stream is given up
 * when the launcher has waited `graceMs` in all for more of it, or when more of it arrived after the exit than
 * any pipe could have held at the exit, which only a descendant that is still writing can cause.
 *
 * Waiting is counted in short ticks, and a tick counts as its own length however late it fires, so a loop that
 * was held never counts as more than one tick of silence. A tick that came due during a hold can fire before
 * input that arrived meanwhile is delivered. The next tick cannot, short of a second hold before the next
 * poll, since the loop polls for input between two timers. So a stream is given up only on a second silent
 * tick in a row.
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

/** One tick of waiting for the read. */
function tick<Value>(pending: Promise<Value>, timer: PipeTimer): Promise<TimeoutOutcome<Value>> {
  return within(timer, pending, { milliseconds: TICK_MS });
}

/**
 * The read's result, or a timeout once waiting for it is no longer justified. Once the grace is spent, one
 * more tick confirms the silence, so input that is already there is not given up on, however much of the
 * grace earlier reads spent, unless the loop is held twice in a row without polling. Its ticks are `wait.timer`'s.
 */
async function readPatiently<Value>(
  pending: Promise<Value>,
  patience: ExitPatience,
  wait: { readonly graceMs: number; readonly timer: PipeTimer },
): Promise<TimeoutOutcome<Value>> {
  let result: TimeoutOutcome<Value> = { kind: "timeout" };
  await runUntilDone(undefined, async () => {
    const outcome = await tick(pending, wait.timer);
    if (outcome.kind === "value") {
      result = outcome;
      return { kind: "done" };
    }
    patience.waitedMs += TICK_MS;
    if (patience.waitedMs < wait.graceMs) {
      return { kind: "continue", next: undefined };
    }
    result = await tick(pending, wait.timer);
    return { kind: "done" };
  });
  return result;
}

export type { ExitPatience };
export { createExitPatience, hasForwardedEnough, readPatiently };
