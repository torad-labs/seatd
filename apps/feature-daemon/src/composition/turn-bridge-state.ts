import type { HarnessProfile } from "#features/harnesses/harness.types.ts";
import type { ScreenService } from "#features/screen/screen.service.ts";
import type { SeatService } from "#features/seats/seat.service.ts";
import type { SubmitLimits } from "#features/submit/submit.types.ts";
import type { TurnEntryService } from "#features/submit/turn-entry.service.ts";
import type { TurnScreen } from "#features/submit/turn-screen.port.ts";
import type { Clock } from "#kernel/clock.port.ts";
import type { SeatInputGate } from "#kernel/seat-input-gate.ts";
import type { SeatName } from "#kernel/seat-name.ts";

/** What the terminal adapter is built from. */
interface TurnEntryBridgeDeps {
  readonly seats: Pick<SeatService, "isPipeSeat" | "isShellSeat" | "summary" | "writeNow">;
  readonly screens: ScreenService;
  /** The harness a seat runs; read at each call, so a profile reload reaches the next entry. */
  harnessOf(seat: SeatName): HarnessProfile | undefined;
  readonly seatInput: SeatInputGate;
  readonly clock: Clock;
  readonly limits: SubmitLimits;
}

/**
 * What the adapter keeps between calls, in memory: only whether the program's box was seen. What an interrupted
 * entry left in the box is the caller's to keep (`typedPieces`, `resumeAt`), since it must outlive this daemon.
 */
interface Memory {
  /** The pid whose input box this daemon has seen drawn, by seat: `program-starting` holds until it has. */
  readonly boxSeenOf: Map<SeatName, number | undefined>;
}

interface Bridge {
  readonly deps: TurnEntryBridgeDeps;
  readonly service: TurnEntryService;
  readonly screen: TurnScreen;
  readonly memory: Memory;
}

export type { Bridge, Memory, TurnEntryBridgeDeps };
