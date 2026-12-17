import type { InputRefusal, SeatInputRefused } from "#kernel/input-refusal.ts";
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
  /**
   * The seat's terminal takes `afterSends` more writes (default none), then refuses every write with `reason` and
   * records none of them, as a terminal whose holder is away does. `undefined` takes writes again.
   */
  refuseInput(
    seat: SeatName,
    refusal: { readonly reason: InputRefusal; readonly afterSends?: number } | undefined,
  ): void;
  /** Called after each send that reached a live seat. */
  onKeys(listener: (seat: SeatName, keys: string) => void): void;
}

export function createSeatKeyboardMemory(): SeatKeyboardMemory {
  const seats = new Map<SeatName, string[]>();
  const refusals = new Map<SeatName, { readonly reason: InputRefusal; takes: number }>();
  const decoder = new TextDecoder();
  let listener: ((seat: SeatName, keys: string) => void) | undefined;

  return {
    sendBytes(seat: SeatName, bytes: Uint8Array): Result<void, SeatGone | SeatInputRefused> {
      const log = seats.get(seat);
      if (log === undefined) {
        return err({ kind: "seatGone", seat });
      }
      const refusal = refusals.get(seat);
      if (refusal !== undefined) {
        if (refusal.takes === 0) {
          return err({ kind: "inputRefused", seat, reason: refusal.reason });
        }
        refusal.takes -= 1;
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
      refusals.delete(seat);
    },
    refuseInput(
      seat: SeatName,
      refusal: { readonly reason: InputRefusal; readonly afterSends?: number } | undefined,
    ): void {
      if (refusal === undefined) {
        refusals.delete(seat);
        return;
      }
      refusals.set(seat, { reason: refusal.reason, takes: refusal.afterSends ?? 0 });
    },
    sent: (seat: SeatName): readonly string[] => [...(seats.get(seat) ?? [])],
    onKeys(next: (seat: SeatName, keys: string) => void): void {
      listener = next;
    },
  };
}
