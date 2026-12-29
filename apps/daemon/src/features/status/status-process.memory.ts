import type { SeatName } from "#kernel/seat-name.ts";
import type { StatusPressureSnapshot, StatusProcessSnapshot } from "./status.types.ts";
import type { StatusProcessPort } from "./status-process.port.ts";

/** The seats' processes in memory, each in its seat's scope until a test moves it. */
export interface StatusProcessMemory extends StatusProcessPort {
  /** The seat's process from now on, in its seat's scope. */
  set(seat: SeatName, record: StatusProcessSnapshot): void;
  /** The seat's program moves to another scope, as `systemd-run --user --scope` moves the program it becomes. */
  changeScope(seat: SeatName): void;
  /** The pressure the seat's run reads as, until it is set again or the seat is removed. */
  setPressure(seat: SeatName, pressure: StatusPressureSnapshot): void;
  remove(seat: SeatName): void;
}

export function createStatusProcessMemory(): StatusProcessMemory {
  const entries = new Map<SeatName, StatusProcessSnapshot>();
  const pressures = new Map<SeatName, StatusPressureSnapshot>();
  const moved = new Set<SeatName>();
  return {
    describe: (seat: SeatName): StatusProcessSnapshot | undefined => entries.get(seat),
    pressure: (seat: SeatName): StatusPressureSnapshot | undefined => pressures.get(seat),
    hasChangedScope: (seat: SeatName): boolean => moved.has(seat),
    changeScope: (seat: SeatName): void => {
      moved.add(seat);
    },
    set: (seat: SeatName, record: StatusProcessSnapshot): void => {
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
