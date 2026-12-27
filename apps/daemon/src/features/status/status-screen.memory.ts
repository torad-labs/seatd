import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { NoScreen, ScreenHash } from "./status.types.ts";
import type { StatusScreenPort } from "./status-screen.port.ts";

export interface StatusScreenMemory extends StatusScreenPort {
  setHash(seat: SeatName, hash: ScreenHash): void;
  setLastLine(seat: SeatName, line: string | undefined): void;
  setIncomplete(seat: SeatName, isIncomplete: boolean): void;
  remove(seat: SeatName): void;
}

export function createStatusScreenMemory(): StatusScreenMemory {
  const hashes = new Map<SeatName, ScreenHash>();
  const lines = new Map<SeatName, string>();
  const incomplete = new Set<SeatName>();
  return {
    readHash: (seat: SeatName): Result<ScreenHash, NoScreen> => {
      const hash = hashes.get(seat);
      if (hash === undefined) {
        return err({ kind: "noScreen", seat });
      }
      return ok(hash);
    },
    lastLine: (seat: SeatName): string | undefined => lines.get(seat),
    isIncomplete: (seat: SeatName): boolean => incomplete.has(seat),
    setIncomplete: (seat: SeatName, isIncomplete: boolean): void => {
      if (isIncomplete) {
        incomplete.add(seat);
        return;
      }
      incomplete.delete(seat);
    },
    setHash: (seat: SeatName, hash: ScreenHash): void => {
      hashes.set(seat, hash);
    },
    setLastLine: (seat: SeatName, line: string | undefined): void => {
      if (line === undefined) {
        lines.delete(seat);
        return;
      }
      lines.set(seat, line);
    },
    remove: (seat: SeatName): void => {
      hashes.delete(seat);
      lines.delete(seat);
      incomplete.delete(seat);
    },
  };
}
