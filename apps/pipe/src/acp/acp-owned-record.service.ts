import type { SessionRecordStore, UserSessionTitle } from "./acp.types.ts";

/**
 * Serializes session-record writes without letting one transient write failure poison subsequent writes.
 * Once removal starts, it waits for any in-flight write to settle and never recreates the record.
 */
function ownedRecord(store: SessionRecordStore): SessionRecordStore {
  let written: Promise<void> = Promise.resolve();
  let removed: Promise<void> | undefined;
  const remove = (): Promise<void> => store.remove();
  const enqueue = (change: () => Promise<void>): Promise<void> => {
    if (removed !== undefined) {
      return removed;
    }
    const previous = written;
    const done = Promise.withResolvers<void>();
    written = done.promise;
    return previous.then(async (): Promise<void> => {
      try {
        await change();
      } finally {
        done.resolve();
      }
    });
  };
  return {
    write: (input: Parameters<SessionRecordStore["write"]>[0]): Promise<void> =>
      enqueue(() => store.write(input)),
    rename: (title: UserSessionTitle): Promise<void> =>
      enqueue(() => store.rename?.(title) ?? Promise.resolve()),
    remove(): Promise<void> {
      removed ??= written.then(remove);
      return removed;
    },
  };
}

export { ownedRecord };
