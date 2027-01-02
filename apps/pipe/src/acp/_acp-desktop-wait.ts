import { manualPipeTimer } from "../pipe/_manual-pipe-timer.ts";
import { type PipeTimer, SYSTEM_TIMER } from "../pipe/pipe-timer.service.ts";

/*
 * A person who takes longer over a question than Desktop waits for the reply to a Stop. The session's short waits run
 * on the system's clock. Its long ones, the one that Stop's reply is bound by among them, pass only when the test says
 * that nearly all of Desktop's wait has.
 */

/** Desktop drops a request it has no reply to by now, and this is just before. */
const NEARLY_DROPPED_MS = 19_500;
/** Longer than any wait of the session's that a test must see pass by itself. */
const LONG_MS = 15_000;

interface DesktopWait {
  readonly timer: PipeTimer;
  /** Passes nearly all of the time Desktop waits for a reply. */
  nearlyRunOut(): void;
}

function desktopWait(): DesktopWait {
  const long = manualPipeTimer();
  return {
    timer: {
      ...SYSTEM_TIMER,
      after: (milliseconds: number, fire: () => void): (() => void) => {
        if (milliseconds < LONG_MS) {
          return SYSTEM_TIMER.after(milliseconds, fire);
        }
        return long.after(milliseconds, fire);
      },
    },
    nearlyRunOut: (): void => long.advance(NEARLY_DROPPED_MS),
  };
}

export type { DesktopWait };
export { desktopWait };
