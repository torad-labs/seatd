import type { ChildExit, PipeChild, PipeRunDeps } from "./pipe-run.types.ts";

/*
 * Stops an outgoing pipe child during a model swap: closes stdin, sends SIGTERM, and escalates to SIGKILL if the
 * child ignores SIGTERM past `SWAP_TERM_TIMEOUT_MS`.
 */

const SWAP_TERM_TIMEOUT_MS = 5000;

export async function stopOutgoingChild(
  deps: Pick<PipeRunDeps, "sleep">,
  child: PipeChild,
): Promise<ChildExit> {
  await Promise.resolve(child.input?.end()).catch(() => undefined);
  child.signal("SIGTERM");
  let hasExited = false;
  const waited = child.exited.then((exit) => {
    hasExited = true;
    return exit;
  });
  void deps.sleep(SWAP_TERM_TIMEOUT_MS).then(() => {
    if (!hasExited) {
      child.signal("SIGKILL");
    }
  });
  return await waited;
}
