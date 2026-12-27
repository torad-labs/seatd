import type { StartRecordStore } from "./pipe-start-records.port.ts";

/*
 * A start-record store whose every operation throws, for the tests of the services that must answer their fallback
 * and say so when the store fails (docs/architecture.md section 2.1). The real store never throws; a port may.
 */

const BROKEN = "the folder is gone";

function fail(): never {
  throw new Error(BROKEN);
}

function createBrokenStore(): StartRecordStore {
  return {
    names: (): readonly string[] => fail(),
    read: (): string | undefined => fail(),
    write: (): boolean => fail(),
    remove: (): boolean => fail(),
    watch: (): (() => void) | undefined => fail(),
  };
}

export { BROKEN, createBrokenStore };
