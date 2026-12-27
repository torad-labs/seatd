import type { PidControl, PidIdentity } from "#features/seats/seat-pipe.port.ts";
import type { Logger } from "#kernel/logger.port.ts";

/*
 * What a daemon's stops have frozen and not yet seen gone (scope-stop.ts). A stop freezes a seat's processes before it
 * kills them, and the loop turns in between, so anything that ends the daemon in that window, a shutdown, its
 * deadline or an exit from other work, would leave them frozen: a stopped process ignores every signal but SIGKILL and
 * SIGCONT, keeps its files open, and no later run finishes a stop an earlier one began. While anything is frozen, the
 * hold listens for the daemon's exit and kills each process before the daemon leaves. An exit listener runs no further
 * turn of the loop, so each kill is the one PidControl sends within its call, bound to the start it was frozen with.
 */

/** Every process frozen and not seen gone, by its pid and the start it was frozen with. */
interface FrozenHold {
  readonly frozen: Map<number, string>;
  /** Kills every process still held; listening for the exit only while the hold is not empty. */
  onExit(): void;
}

function createFrozenHold(deps: {
  readonly pids: Pick<PidControl, "signal">;
  readonly logger: Logger;
}): FrozenHold {
  const frozen = new Map<number, string>();
  const onExit = (): void => {
    for (const [pid, start] of frozen) {
      deps.pids.signal({ pid, start }, "SIGKILL").catch((error: unknown) => {
        deps.logger.warn("a process a stop froze could not be killed as the daemon left", {
          pid,
          error: String(error),
        });
      });
    }
  };
  return { frozen, onExit };
}

/** Holds each of `processes` before it is frozen, so an exit from here on kills it. */
function holdFrozen(hold: FrozenHold, processes: readonly PidIdentity[]): void {
  if (hold.frozen.size === 0 && processes.length > 0) {
    process.on("exit", hold.onExit);
  }
  for (const each of processes) {
    hold.frozen.set(each.pid, each.start);
  }
}

/** Lets go of each of `processes` that is gone, where it is still the process held under its pid. */
function releaseGone(hold: FrozenHold, processes: readonly PidIdentity[]): void {
  if (hold.frozen.size === 0) {
    return;
  }
  for (const each of processes.filter((gone) => hold.frozen.get(gone.pid) === gone.start)) {
    hold.frozen.delete(each.pid);
  }
  if (hold.frozen.size === 0) {
    process.off("exit", hold.onExit);
  }
}

export type { FrozenHold };
export { createFrozenHold, holdFrozen, releaseGone };
