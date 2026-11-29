import type { SeatName } from "#kernel/seat-name.ts";
import type { ScreenHash } from "./screen.types.ts";

/**
 * What the screen feature tells the outside world. The composition root satisfies it with the events
 * service (03-layers-and-boundaries.md, the cross-feature table).
 *
 * `output` is called once per PTY chunk, with the chunk itself; `hashChanged` once per event-loop
 * turn per dirty seat, and only when the frame's hash actually moved
 * (10-hot-path-and-performance.md).
 */
export interface ScreenEvents {
  output(seat: SeatName, chunk: Uint8Array): void;
  hashChanged(seat: SeatName, hash: ScreenHash): void;
}
