import type { SeatName } from "#kernel/seat-name.ts";
import type { LaunchAttempt, SeatCore } from "./seat-core.service.ts";
import { seatKeyOf } from "./seat-names.service.ts";

/* Every launch of a seat from its call to its answer: what a stop waits for, and what it ends. */

/** One launch of `seat`. It hears a stop of the seat it waits for on the signal it is given (`stopLaunches`). */
interface Launching<Answer> {
  readonly seat: SeatName;
  launch(stopped: AbortSignal): Promise<Answer>;
}

/** Runs one launch and tracks it until it answers. */
export function trackLaunch<Answer>(core: SeatCore, launching: Launching<Answer>): Promise<Answer> {
  const { seat } = launching;
  const stop = new AbortController();
  const answered = launching.launch(stop.signal);
  const attempt: LaunchAttempt = { answered, stop };
  const pending = core.spawnsInFlight.get(seat) ?? new Set<LaunchAttempt>();
  core.spawnsInFlight.set(seat, pending);
  pending.add(attempt);
  const forget = (): void => {
    pending.delete(attempt);
    if (pending.size === 0 && core.spawnsInFlight.get(seat) === pending) {
      core.spawnsInFlight.delete(seat);
    }
  };
  void answered.then(forget, forget);
  return answered;
}

export async function awaitSpawns(core: SeatCore, seat: SeatName): Promise<boolean> {
  const pending = core.spawnsInFlight.get(seat);
  if (pending === undefined || pending.size === 0) {
    return false;
  }
  await Promise.allSettled([...pending].map((attempt) => attempt.answered));
  return true;
}

/**
 * Ends every launch that is to follow the seat's current generation, under any name that reaches the seat: a stop asked
 * for after the launch wins over it. A launch that waits for the survivors to be counted ends too, however long the host
 * would take. A seat that is still starting, or that nothing runs under, otherwise leaves them alone.
 */
export function stopLaunches(core: SeatCore, name: SeatName): void {
  const seat = seatKeyOf(core, name);
  const kind = core.deps.registry.get(seat)?.state.kind;
  const isNothingEnding = kind === undefined || kind === "settled";
  if (kind === "spawning" || (isNothingEnding && core.isSurvivorSetKnown)) {
    return;
  }
  for (const [asked, pending] of core.spawnsInFlight) {
    if (seatKeyOf(core, asked) === seat) {
      for (const attempt of pending) {
        attempt.stop.abort();
      }
    }
  }
}
