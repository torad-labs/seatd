import type { HarnessProfile } from "#features/harnesses/harness.types.ts";
import { inputComposerOf } from "#features/harnesses/input-composer.policy.ts";
import type { ScreenService } from "#features/screen/screen.service.ts";
import type { SeatGone } from "#features/submit/submit.types.ts";
import type { EntryView } from "#features/submit/turn-entry.types.ts";
import type { TurnScreen } from "#features/submit/turn-screen.port.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { createScreenObserverBridge } from "./screen-observer-bridge.ts";
import { frameOf, viewOf } from "./turn-frame.ts";

/**
 * What entering a turn reads of the screen: the closed loop's observer, and the view of the frame around the box at
 * each look, so a key is typed only on a frame that showed the box and no dialog just before it.
 */
function createTurnScreenBridge(deps: {
  readonly screens: ScreenService;
  harnessOf(seat: SeatName): HarnessProfile | undefined;
}): TurnScreen {
  const observer = createScreenObserverBridge({
    screens: deps.screens,
    boxOf: (seat: SeatName) => deps.harnessOf(seat)?.inputBox,
    composerOf: (seat: SeatName) => inputComposerOf(deps.harnessOf(seat)),
  });
  return {
    ...observer,
    readEntryView: (seat: SeatName): Result<EntryView, SeatGone> => {
      const turn = frameOf(deps.screens, seat, deps.harnessOf(seat));
      if (turn === undefined) {
        return err({ kind: "seatGone", seat });
      }
      return ok(viewOf(turn));
    },
  };
}

export { createTurnScreenBridge };
