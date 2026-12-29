import type { ManagedRetry, Registration } from "./managed.port.ts";
import { busy } from "./managed-dispatch.service.ts";
import { current, type LaunchDeps, start } from "./managed-launch.service.ts";
import { reservedAgain } from "./managed-observation.service.ts";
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
  if (record.request.scoped === true && deps.peerSupport !== "live") {
    return record;
  }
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

/** `isAsked`: a caller asks for this launch now, so one that failed with nothing started is started. */
type Ensure = (
  store: TaskStore,
  record: Registration,
  isNew: boolean,
  isAsked?: boolean,
) => Promise<Registration>;
type Open = (deps: LaunchDeps, store: TaskStore, record: Registration) => Promise<Registration>;
interface Openings {
  readonly ensure: Ensure;
  /** Starts the lost sessions that asked for it again, as each may be. */
  restore(): void;
  close(): void;
}
interface Comebacks {
  /** Looks at the launch now, and again after growing waits while something is left to do for it. */
  follow(key: string): void;
  close(): void;
}
/** One retry for each launch, so that one which waits for long holds up no other. */
function createComebacks(base: ManagedDeps, look: (key: string) => Promise<boolean>): Comebacks {
  const retries = new Map<string, ManagedRetry>();
  let isClosed = false;
  return {
    follow(key: string): void {
      if (isClosed) {
        return;
      }
      const retry = retries.get(key) ?? base.io.retrying(() => look(key));
      retries.set(key, retry);
      void retry.run().catch((error: unknown) => {
        base.io.logger.error("restoring a managed session failed", { error });
      });
    },
    close(): void {
      isClosed = true;
      for (const retry of retries.values()) {
        retry.stop();
      }
    },
  };
}
type Once = (open: Open, store: TaskStore, asked: Registration) => Promise<Registration>;
/** One look at a launch that comes back. Answers whether it is still to be started, or to end. */
async function restoreOne(base: ManagedDeps, once: Once, key: string): Promise<boolean> {
  const store = base.store(false);
  const row = store?.launch(key);
  if (store === undefined || row?.receipt.restore === undefined) {
    return false;
  }
  // Whatever were started now would end with the host's stop, and count as a start.
  if (await base.io.isHostStopping()) {
    return true;
  }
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
}
/** The launch as it is now. A caller asks for it, so one that failed with nothing of it started is started. */
async function askedFor(deps: LaunchDeps, store: TaskStore, record: Registration): Promise<Registration> {
  const seen = await followed(deps, store, record);
  const again = reservedAgain(store, seen);
  if (again?.receipt.status !== "reserved") {
    return again ?? seen;
  }
  return await started(deps, store, again);
}
function openings(base: ManagedDeps): Openings {
  // Deduplicate launch and adoption only. A prompt answer or cancellation must be able to pass input.
  const opening = new Map<string, Promise<Registration>>();
  const comebacks = createComebacks(base, (key: string) => restoreOne(base, once, key));
  const deps: LaunchDeps = { ...base, onEnded: comebacks.follow };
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
  async function ensure(
    store: TaskStore,
    record: Registration,
    isNew: boolean,
    isAsked?: boolean,
  ): Promise<Registration> {
    let open = followed;
    if (isNew) {
      open = started;
    } else if (isAsked === true) {
      open = askedFor;
    }
    const seen = await once(open, store, record);
    if (seen.receipt.restore?.state === "waiting" && record.receipt.restore?.state !== "waiting") {
      comebacks.follow(record.request.launchKey);
    }
    return seen;
  }
  return {
    ensure,
    restore(): void {
      for (const { request, receipt } of base.store(false)?.openLaunches() ?? []) {
        if (receipt.restore !== undefined) {
          comebacks.follow(request.launchKey);
        }
      }
    },
    close: comebacks.close,
  };
}

export { type Ensure, openings };
