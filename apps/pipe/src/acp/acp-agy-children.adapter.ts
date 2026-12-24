import { describeError } from "./acp-error.policy.ts";

/*
 * Every `agy` a `seatd-pipe --agy` process started and has not yet seen exit (`agy-process.adapter.ts`). A session
 * knows the `agy` of its live connection and of the connections it is opening; one it has closed it has let go of,
 * though the process may still be there: asked to end, and not yet gone. When the launcher dies nobody is left to
 * wait for any of them (`acp-parent-watch.adapter.ts`), so each is killed through the handle it was started by,
 * whatever the session still knows of it, and none is started after.
 *
 * A translator does not end while one is still there either. An `agy` asked to end is given a moment to go; the
 * escalation that follows the request is a timer of this process, which only runs while the process does. So the
 * process waits until each child's exit is seen (`settle`), and one that outstays the wait is killed.
 *
 * A handle is of one child of this process, which is not reaped until its exit is seen here: the pid it signals is
 * that child's and no other process's. Only the child is signalled, never a group: a command `agy` ran leads a group
 * of its own and is left running, and its launch record is kept.
 */

/** The part of a spawned child this needs: its end, and a signal for it alone. */
interface AgyChild {
  readonly exited: Promise<unknown>;
  kill(signal: "SIGKILL"): void;
}

/** How long an `agy` asked to end is waited for before it is killed, as a closing channel gives it. */
const END_GRACE_MS = 3000;

interface AgyChildren {
  /** Whether an `agy` may still be started: not once they were ended. */
  mayStart(): boolean;
  /** Holds a child just started until its exit is seen. */
  own(child: AgyChild): void;
  /** Kills every child whose exit was not seen yet, synchronously, and lets none be started after. */
  endAll(): void;
  /**
   * Settles once every child held was seen to exit, and lets none be started after. A child still there `graceMs`
   * after this is asked (`END_GRACE_MS` unless given) is killed, so the wait ends. The launcher's death meanwhile
   * ends them at once (`endAll`).
   */
  settle(graceMs?: number): Promise<void>;
  /** How many children are held: started, and not seen to exit. */
  held(): number;
}

function createAgyChildren(log: (line: string) => void): AgyChildren {
  const children = new Set<AgyChild>();
  let isEnded = false;
  const killEach = (): void => {
    for (const child of children) {
      try {
        child.kill("SIGKILL");
      } catch (error: unknown) {
        // One child that could not be signalled never keeps the others.
        log(`seatd-pipe: an agent process could not be ended (${describeError(error)})`);
      }
    }
  };
  return {
    mayStart: (): boolean => !isEnded,
    own: (child: AgyChild): void => {
      children.add(child);
      const seen = (): void => {
        children.delete(child);
      };
      child.exited.then(seen, seen);
    },
    endAll: (): void => {
      isEnded = true;
      killEach();
    },
    settle: async (graceMs: number = END_GRACE_MS): Promise<void> => {
      isEnded = true;
      if (children.size === 0) {
        return;
      }
      // Not unref'd: the process is held until every child is gone, and this is what bounds that.
      const outstayed = setTimeout(killEach, graceMs);
      await Promise.allSettled([...children].map((child) => child.exited));
      clearTimeout(outstayed);
    },
    held: (): number => children.size,
  };
}

/** The children of this process. */
const processAgyChildren: AgyChildren = createAgyChildren((line: string): void => {
  process.stderr.write(`${line}\n`);
});

export type { AgyChild, AgyChildren };
export { createAgyChildren, processAgyChildren };
