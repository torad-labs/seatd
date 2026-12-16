import type { InputRefusal } from "#kernel/input-refusal.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatCore, SeatRuntime } from "./seat-core.service.ts";
import type { SeatPressure, SeatPressureCounts } from "./seat-input.types.ts";

/*
 * What pressure cost a seat's generation, counted where the daemon already decides it: a write its terminal refused
 * (seat-input.service.ts) and output that never reached the seat (seat-spawn-output.service.ts): a drop of unread
 * output the terminal holder reported, or a replay the holder had cut when this daemon took the seat over.
 * Nothing samples, nothing reads terminal content, and a count is one map update beside a refusal that was already
 * being answered or logged. `status` reads it (`seatPressure`), so an operator can tell a seat under pressure, or one
 * that lost input or output, without the daemon's log.
 */

/**
 * The byte count a keystroke written now would carry, which is what `inputBlocked` asks the terminal about. A clear
 * answer is for a keystroke: larger input can still be refused while the holder's queue is near its limit.
 */
const KEYSTROKE_BYTES = 1;

/** Why a keystroke written to the live seat now would be refused, asked of its terminal without sending anything. */
function inputBlockedNow(core: SeatCore, seat: SeatName, runtime: SeatRuntime): InputRefusal | undefined {
  if (core.deps.registry.get(seat)?.state.kind !== "live") {
    return undefined;
  }
  return runtime.process?.inputRefusal?.(KEYSTROKE_BYTES);
}

/** A generation's counts as it starts: nothing refused, nothing dropped. */
export function noPressure(): SeatPressureCounts {
  return { inputRefused: new Map(), outputGaps: 0 };
}

/** One write of caller input that the generation's terminal refused, for `reason`. */
export function countInputRefused(runtime: SeatRuntime, reason: InputRefusal): void {
  const counts = runtime.pressure.inputRefused;
  counts.set(reason, (counts.get(reason) ?? 0) + 1);
}

/** The terminal holder dropped output of the generation's terminal that this daemon never received. */
export function countOutputGap(runtime: SeatRuntime): void {
  runtime.pressure.outputGaps += 1;
}

/** The pressure on the seat's current generation, or undefined for a seat the daemon holds no generation of. */
export function seatPressure(core: SeatCore, seat: SeatName): SeatPressure | undefined {
  const runtime = core.runtimes.get(seat);
  if (runtime === undefined) {
    return undefined;
  }
  return {
    inputBlocked: inputBlockedNow(core, seat, runtime),
    inputRefused: new Map(runtime.pressure.inputRefused),
    outputGaps: runtime.pressure.outputGaps,
  };
}
