import type { HeldPathLease, PathLease } from "@seatd/host/path-lease.port";

/*
 * The host's folder lease, watched for the stage of the ownership model (`_acp-ownership-stage.ts`). A lease one
 * translator gave back can be refused to the next that asks: a child the test's process forked holds a copy of its
 * descriptors until its exec, and on a loaded machine that takes as long as it takes. Such a refusal says nothing of
 * the folder, so the stage asks again when it sees one, and it sees one here: a take refused as held, of a path that
 * no translator of this process holds.
 */

interface WatchedLease {
  /** The host's lease, each take and each giving back noted. */
  readonly lease: PathLease;
  /** Forgets the refusals seen so far. */
  mark(): void;
  /** Whether a take since the last `mark` was refused as held for a path nothing in this process holds. */
  lagged(): boolean;
  /**
   * Waits until every lease this process gave back can be taken again, for a translator that is a process of its own
   * and cannot say why it was refused: each is taken and given back at once, with nothing run between, so no child
   * forked meanwhile has a copy of it. It ends without that only when `isOver` says nothing will come of it.
   */
  freed(isOver: () => boolean): Promise<void>;
  /**
   * Sets a gate on `path`: at the `nth` take of it given from now, its `change` runs once, as soon as the taker lets
   * anything else run. A taker reads what it decides on with the lease just taken, in one piece of work, and acts
   * on it only after it has let the event loop turn: so the change falls after that read and before the act, at
   * every run alike, and nothing of the taker is replaced to put it there. What comes back withdraws a gate no
   * take has come to.
   */
  gate(path: string, at: { readonly nth: number; change(): void }): () => void;
}

/** How long between two tries of a lease a forked child still holds. No wait counts them. */
const POLL_MS = 2;

/** The gates set on paths: each runs its change once, right after the take it was set for. */
function gatesOf(): Pick<WatchedLease, "gate"> & { passed(path: string): void } {
  const gates = new Map<string, { left: number; change(): void }>();
  return {
    passed: (path: string): void => {
      const gate = gates.get(path);
      if (gate === undefined) {
        return;
      }
      gate.left -= 1;
      if (gate.left === 0) {
        gates.delete(path);
        queueMicrotask(gate.change);
      }
    },
    gate: (path: string, at: { readonly nth: number; change(): void }): (() => void) => {
      const gate = { left: at.nth, change: at.change };
      gates.set(path, gate);
      return (): void => {
        if (gates.get(path) === gate) {
          gates.delete(path);
        }
      };
    },
  };
}

function watchedLease(host: PathLease): WatchedLease {
  const held = new Set<string>();
  const givenBack = new Set<string>();
  let isLagging = false;
  const gates = gatesOf();
  const kept = (path: string, lease: HeldPathLease): HeldPathLease => {
    held.add(path);
    givenBack.delete(path);
    return {
      release: (): void => {
        held.delete(path);
        givenBack.add(path);
        lease.release();
      },
      retire: (): void => {
        held.delete(path);
        lease.retire();
      },
    };
  };
  return {
    lease: {
      begin: (path: string): ReturnType<PathLease["begin"]> => {
        const begun = host.begin(path);
        if (!begun.ok) {
          return begun;
        }
        return { ok: true, value: kept(path, begun.value) };
      },
      take: (path: string): ReturnType<PathLease["take"]> => {
        const taken = host.take(path);
        if (taken.ok) {
          gates.passed(path);
          return { ok: true, value: kept(path, taken.value) };
        }
        if (taken.error.reason === "held" && !held.has(path)) {
          isLagging = true;
        }
        return taken;
      },
    },
    mark: (): void => {
      isLagging = false;
    },
    lagged: (): boolean => isLagging,
    gate: gates.gate,
    freed: async (isOver: () => boolean): Promise<void> => {
      for (const path of [...givenBack]) {
        for (;;) {
          const probe = host.take(path);
          if (probe.ok) {
            probe.value.release();
          }
          if (probe.ok || probe.error.reason !== "held" || held.has(path) || isOver()) {
            break;
          }
          await Bun.sleep(POLL_MS);
        }
      }
    },
  };
}

export type { WatchedLease };
export { watchedLease };
