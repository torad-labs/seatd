import type { Journal, Snapshot } from "./action-ledger.port.ts";

function memoryJournal<T>(): Journal<T> {
  let latest: Snapshot<T> | undefined;
  return {
    load: () => structuredClone(latest),
    commit(revision: number, value: T): void {
      if (revision !== (latest?.revision ?? 0)) {
        throw new Error("stale journal writer");
      }
      latest = { revision: revision + 1, value: structuredClone(value) };
    },
  };
}

export { memoryJournal };
