import { describeError } from "./pipe-relay-framing.policy.ts";
import type { ChildExit, PipeChild, PipeRunDeps } from "./pipe-run.types.ts";

/*
 * Stops an outgoing pipe child during a model swap: closes stdin, sends SIGTERM, and escalates to SIGKILL if the
 * child ignores SIGTERM past `SWAP_TERM_TIMEOUT_MS`.
 */

const SWAP_TERM_TIMEOUT_MS = 5000;
const CLOSED_PIPE_CODES: ReadonlySet<string> = new Set([
  "EPIPE",
  "ERR_STREAM_DESTROYED",
  "ECONNRESET",
  "EBADF",
]);

function isClosedPipeError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    CLOSED_PIPE_CODES.has(error.code)
  );
}

export async function stopOutgoingChild(
  deps: Pick<PipeRunDeps, "sleep" | "err">,
  child: PipeChild,
): Promise<ChildExit> {
  await Promise.resolve(child.input?.end()).catch((error: unknown) => {
    if (isClosedPipeError(error)) {
      return;
    }
    deps.err(`seatd-pipe: closing outgoing child input failed: ${describeError(error)}`);
  });
  child.signal("SIGTERM");
  let hasExited = false;
  const waited = child.exited.then((exit) => {
    hasExited = true;
    return exit;
  });
  void deps
    .sleep(SWAP_TERM_TIMEOUT_MS)
    .then(() => {
      if (!hasExited) {
        child.signal("SIGKILL");
      }
    })
    .catch((error: unknown) => {
      deps.err(`seatd-pipe: outgoing child SIGKILL escalation failed: ${describeError(error)}`);
    });
  return await waited;
}

/** A rejected replacement never gave its stdout to the application. Release it even if stopping fails. */
export async function stopAbandonedChild(
  deps: Pick<PipeRunDeps, "sleep" | "err">,
  child: PipeChild,
): Promise<ChildExit | undefined> {
  child.abandonOutput?.();
  try {
    return await stopOutgoingChild(deps, child);
  } catch (error: unknown) {
    deps.err(`seatd-pipe: stopping abandoned replacement failed: ${describeError(error)}`);
    return undefined;
  }
}
