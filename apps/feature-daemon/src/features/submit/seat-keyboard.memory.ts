import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatKeyboard } from "./seat-keyboard.port.ts";
import type { SeatGone } from "./submit.types.ts";

/** A keyboard over in-memory seats. It records what each seat was sent and tells a listener, like a TUI. */
export interface SeatKeyboardMemory extends SeatKeyboard {
  addSeat(seat: SeatName): void;
  removeSeat(seat: SeatName): void;
  /** Everything sent to the seat, one string per send, decoded as UTF-8. */
  sent(seat: SeatName): readonly string[];
  /** Called after each send that reached a live seat. */
  onKeys(listener: (seat: SeatName, keys: string) => void): void;
}

export function createSeatKeyboardMemory(): SeatKeyboardMemory {
  const seats = new Map<SeatName, string[]>();
  const decoder = new TextDecoder();
  let listener: ((seat: SeatName, keys: string) => void) | undefined;

  return {
    sendBytes(seat: SeatName, bytes: Uint8Array): Result<void, SeatGone> {
      const log = seats.get(seat);
      if (log === undefined) {
        return err({ kind: "seatGone", seat });
      }
      const keys = decoder.decode(bytes);
      log.push(keys);
      listener?.(seat, keys);
      return ok();
    },
    addSeat(seat: SeatName): void {
      seats.set(seat, []);
    },
    removeSeat(seat: SeatName): void {
      seats.delete(seat);
    },
    sent: (seat: SeatName): readonly string[] => [...(seats.get(seat) ?? [])],
    onKeys(next: (seat: SeatName, keys: string) => void): void {
      listener = next;
    },
  };
}
