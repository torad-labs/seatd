import type { PipeTimer } from "../pipe/pipe-timer.service.ts";
import type { SeatlessStart } from "./pipe-seatless-start.policy.ts";

/** How long the starter of a seatless launch is kept waiting for old journals to go. The next launch goes on with it. */
const LAST_SWEEP_MS = 1000;

/** A launcher looks through its folder before it ends. Whoever waits for a seatless one has a time limit of their own. */
async function lastSweep(
  sweep: () => Promise<unknown>,
  { seatless, timer }: { readonly seatless?: SeatlessStart | undefined; readonly timer: PipeTimer },
): Promise<void> {
  const swept = sweep();
  if (seatless === undefined) {
    await swept;
    return;
  }
  const late = Promise.withResolvers<void>();
  const cancel = timer.after(LAST_SWEEP_MS, late.resolve);
  try {
    await Promise.race([swept, late.promise]);
  } finally {
    cancel();
  }
}

export { lastSweep };
