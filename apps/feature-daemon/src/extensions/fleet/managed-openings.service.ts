import type { Registration } from "./managed.port.ts";
import { busy } from "./managed-dispatch.service.ts";
import { current, type LaunchDeps, start } from "./managed-launch.service.ts";
import { isUnfinished, judged, succession } from "./managed-restore.service.ts";
import type { ManagedDeps, TaskStore } from "./task-store.port.ts";

/* What opens managed sessions: a launch, the adoption of a running one, and the return of a lost one, never two at once. */

/** The launch as it is now, and whether it comes back if its episode is over. */
async function followed(deps: LaunchDeps, store: TaskStore, record: Registration): Promise<Registration> {
  return judged(deps, store, await current(deps, store, record));
}
async function started(deps: LaunchDeps, store: TaskStore, record: Registration): Promise<Registration> {
  return judged(deps, store, await start(deps, store, record));
}
/** Starts a lost session again, if it may be by now. */
async function restarted(deps: LaunchDeps, store: TaskStore, record: Registration): Promise<Registration> {
  const next = await succession(deps, store, record);
  if (next === undefined) {
    return store.launch(record.request.launchKey) ?? record;
  }
  deps.io.logger.info("starting a lost managed session again", {
    seat: record.seat,
    reason: record.receipt.restore?.reason,
  });
  return await started(deps, store, next);
}

type Ensure = (store: TaskStore, record: Registration, isNew: boolean) => Promise<Registration>;
type Open = (deps: LaunchDeps, store: TaskStore, record: Registration) => Promise<Registration>;
interface Openings {
  readonly ensure: Ensure;
  /** Starts the lost sessions that asked for it again, as each may be. */
  restore(): void;
  close(): void;
}
function openings(base: ManagedDeps): Openings {
  // Deduplicate launch and adoption only. A prompt answer or cancellation must be able to pass input.
  const opening = new Map<string, Promise<Registration>>();
  const retry = base.io.retrying(() => restoreAll());
  function restore(): void {
    void retry.run().catch((error: unknown) => {
      base.io.logger.error("restoring managed sessions failed", { error });
    });
  }
  const deps: LaunchDeps = { ...base, onEnded: restore };
  function once(open: Open, store: TaskStore, asked: Registration): Promise<Registration> {
    const key = asked.request.launchKey;
    const prior = opening.get(key);
    if (prior !== undefined) {
      return prior;
    }
    // As it is now: the caller may have read it before something it waited for.
    const pending = open(deps, store, store.launch(key) ?? asked);
    const done = pending.finally(() => {
      opening.delete(key);
    });
    opening.set(key, done);
    return done;
  }
  async function ensure(store: TaskStore, record: Registration, isNew: boolean): Promise<Registration> {
    let open = followed;
    if (isNew) {
      open = started;
    }
    const seen = await once(open, store, record);
    if (seen.receipt.restore?.state === "waiting" && record.receipt.restore?.state !== "waiting") {
      restore();
    }
    return seen;
  }
  /** One look at every launch that comes back. Answers whether one is still to be started, or to end. */
  async function restoreAll(): Promise<boolean> {
    const store = base.store(false);
    if (store === undefined) {
      return false;
    }
    const rows = store.openLaunches().filter(({ receipt }) => receipt.restore !== undefined);
    if (rows.length === 0) {
      return false;
    }
    // Whatever were started now would end with the host's stop, and count as a start.
    if (await base.io.isHostStopping()) {
      return true;
    }
    const left = await Promise.all(
      rows.map(async (row) => {
        try {
          let seen = await once(followed, store, row);
          if (seen.receipt.restore?.state === "waiting") {
            seen = await once(restarted, store, seen);
          }
          return isUnfinished(base, seen);
        } catch (error) {
          busy(base, error);
          return true;
        }
      }),
    );
    return left.includes(true);
  }
  return { ensure, restore, close: retry.stop };
}

export { type Ensure, openings };
