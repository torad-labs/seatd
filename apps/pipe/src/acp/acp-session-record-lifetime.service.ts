import type { SessionRecordStore, UserSessionTitle } from "./acp.types.ts";

/*
 * How long a `seatd-pipe --acp` session's record (`<config>/sessions/<pid>.json`) takes writes: until the session
 * stops, after which it is withdrawn for good.
 */

/** A stopped session drains the record writes it already accepted, then withdraws the record for good. */
function sessionRecordLifetime(store: SessionRecordStore): SessionRecordStore {
  let pending = Promise.resolve();
  let isRemoved = false;
  const enqueue = (change: () => Promise<void>): Promise<void> => {
    if (isRemoved) {
      return Promise.resolve();
    }
    pending = pending.then(change, change);
    return pending;
  };
  return {
    ...store,
    write: (input: Parameters<SessionRecordStore["write"]>[0]): Promise<void> =>
      enqueue(() => store.write(input)),
    rename: (title: UserSessionTitle): Promise<void> =>
      enqueue(() => store.rename?.(title) ?? Promise.resolve()),
    remove: (): Promise<void> => {
      isRemoved = true;
      const remove = (): Promise<void> => store.remove();
      return pending.then(remove, remove);
    },
    removeSync: (): void => {
      isRemoved = true;
      store.removeSync?.();
    },
  };
}

export { sessionRecordLifetime };
