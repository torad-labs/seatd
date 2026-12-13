import type { SeatName } from "#kernel/seat-name.ts";
import type { StatusLaunchSnapshot } from "./status.types.ts";
import type { StatusProcessPort } from "./status-process.port.ts";

interface ProcessRecord {
  readonly pid: number | undefined;
  readonly hasExited: boolean;
  readonly exitCode: number | undefined;
  readonly signal: string | undefined;
  /** The seat's episode id; a record set without one has none. */
  readonly id?: string | undefined;
  /** The seat's work label; a record set without one has none. */
  readonly work?: string | undefined;
  /** The seat's launch; a record set without one has none. */
  readonly launch?: StatusLaunchSnapshot | undefined;
}

export interface StatusProcessMemory extends StatusProcessPort {
  set(seat: SeatName, record: ProcessRecord): void;
  remove(seat: SeatName): void;
}

export function createStatusProcessMemory(): StatusProcessMemory {
  const entries = new Map<SeatName, ProcessRecord>();
  return {
    describe: (seat: SeatName): ReturnType<StatusProcessPort["describe"]> => {
      const record = entries.get(seat);
      if (record === undefined) {
        return undefined;
      }
      return { ...record, work: record.work, launch: record.launch };
    },
    set: (seat: SeatName, record: ProcessRecord): void => {
      entries.set(seat, record);
    },
    remove: (seat: SeatName): void => {
      entries.delete(seat);
    },
  };
}
