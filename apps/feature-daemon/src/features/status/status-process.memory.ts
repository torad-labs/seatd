import type { SeatName } from "#kernel/seat-name.ts";
import type { StatusLaunchSnapshot, StatusPressureSnapshot } from "./status.types.ts";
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

/** The seats' processes in memory, each in its seat's scope until a test moves it. */
export interface StatusProcessMemory extends StatusProcessPort {
  /** The seat's process from now on, in its seat's scope. */
  set(seat: SeatName, record: ProcessRecord): void;
  /** The seat's program moves to another scope, as `systemd-run --user --scope` moves the program it becomes. */
  changeScope(seat: SeatName): void;
  /** The pressure the seat's run reads as, until it is set again or the seat is removed. */
  setPressure(seat: SeatName, pressure: StatusPressureSnapshot): void;
  remove(seat: SeatName): void;
}

export function createStatusProcessMemory(): StatusProcessMemory {
  const entries = new Map<SeatName, ProcessRecord>();
  const pressures = new Map<SeatName, StatusPressureSnapshot>();
  const moved = new Set<SeatName>();
  return {
    describe: (seat: SeatName): ReturnType<StatusProcessPort["describe"]> => {
      const record = entries.get(seat);
      if (record === undefined) {
        return undefined;
      }
      return { ...record, work: record.work, launch: record.launch };
    },
    pressure: (seat: SeatName): StatusPressureSnapshot | undefined => pressures.get(seat),
    hasChangedScope: (seat: SeatName): boolean => moved.has(seat),
    changeScope: (seat: SeatName): void => {
      moved.add(seat);
    },
    set: (seat: SeatName, record: ProcessRecord): void => {
      entries.set(seat, record);
      moved.delete(seat);
    },
    setPressure: (seat: SeatName, pressure: StatusPressureSnapshot): void => {
      pressures.set(seat, pressure);
    },
    remove: (seat: SeatName): void => {
      entries.delete(seat);
      pressures.delete(seat);
      moved.delete(seat);
    },
  };
}
