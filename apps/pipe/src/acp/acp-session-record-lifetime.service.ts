import type { SessionRecord, SessionRecordStore, SessionWork, UserSessionTitle } from "./acp.types.ts";

/*
 * A `seatd-pipe --acp` session's hold on its record (`<config>/sessions/<pid>.json`): which session it is, and
 * whether it is working. Nothing writes the status itself. Each kind of work says when it begins and ends, and the
 * record is busy while any is under way, so one ending never hides another still running. It takes writes until the
 * session stops, after which it is withdrawn for good.
 */

/** A stopped session drains the record writes it already accepted, then withdraws the record for good. */
function sessionRecordLifetime(store: SessionRecordStore, startingSessionId: string): SessionRecord {
  let pending = Promise.resolve();
  let isRemoved = false;
  let sessionId = startingSessionId;
  const underWay = new Set<SessionWork>();
  const enqueue = (change: () => Promise<void>): Promise<void> => {
    if (isRemoved) {
      return Promise.resolve();
    }
    pending = pending.then(change, change);
    return pending;
  };
  const write = (userTitle?: UserSessionTitle): Promise<void> => {
    const status = { isBusy: underWay.size > 0, sessionId, ...(userTitle !== undefined && { userTitle }) };
    return enqueue(() => store.write(status));
  };
  return {
    setPeerSocket: (path: string): void => store.setPeerSocket?.(path),
    rename: (title: UserSessionTitle): Promise<void> =>
      enqueue(() => store.rename?.(title) ?? Promise.resolve()),
    identify: (session: Parameters<SessionRecord["identify"]>[0]): Promise<void> => {
      ({ sessionId } = session);
      return write(session.userTitle);
    },
    setWorking: (work: SessionWork, isUnderWay: boolean): Promise<void> => {
      if (isUnderWay) {
        underWay.add(work);
      } else {
        underWay.delete(work);
      }
      return write();
    },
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
