import type { VerbsInFlight } from "./daemon.types.ts";

function add(counts: Map<string, number>, verb: string, by: number): void {
  const count = (counts.get(verb) ?? 0) + by;
  if (count === 0) {
    counts.delete(verb);
  } else {
    counts.set(verb, count);
  }
}

/**
 * The verbs the server is answering, by name, and who waits for none to be left. A verb enters before
 * it runs and leaves when it settles, whether it answered or threw; the server never counts the
 * quiesce verb itself, so a drain does not wait on the request that asked for it. Each verb that ever
 * entered is counted too, so the watch on the main loop can tell which ones ran while it was late
 * (docs/agent-integration.md, section 10.1). The daemon's dispatch and the memory server count with this one.
 */
interface InFlightTracker {
  /** Counts `verb` in, and answers what counts it out: once, however often it is called. */
  enter(verb: string): () => void;
  /** Resolves at once when nothing runs, otherwise when the last verb running leaves. */
  settled(): Promise<void>;
  verbs(): VerbsInFlight;
}

function createInFlightTracker(): InFlightTracker {
  const running = new Map<string, number>();
  const entered = new Map<string, number>();
  let waiters: Array<() => void> = [];

  function releaseWaiters(): void {
    if (running.size > 0) {
      return;
    }
    const woken = waiters;
    waiters = [];
    for (const wake of woken) {
      wake();
    }
  }

  function enter(verb: string): () => void {
    add(running, verb, 1);
    add(entered, verb, 1);
    let hasLeft = false;
    return (): void => {
      if (hasLeft) {
        return;
      }
      hasLeft = true;
      add(running, verb, -1);
      releaseWaiters();
    };
  }

  function settled(): Promise<void> {
    if (running.size === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      waiters.push(resolve);
    });
  }

  function verbs(): VerbsInFlight {
    return { running: Object.fromEntries(running), entered: Object.fromEntries(entered) };
  }

  return { enter, settled, verbs };
}

export type { InFlightTracker };
export { createInFlightTracker };
