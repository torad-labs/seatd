import type {
  CapacityReading,
  CapacityWaitOutcome,
  CapacityWaitRequest,
} from "#features/seats/seat-capacity-wait.types.ts";
import type { SeatWorld } from "./_seat-world.ts";

/*
 * What the tests of a caller waiting for a seat slot share: a caller started and watched without awaiting it, and a
 * look that says how many callers the seat service holds, which is how a test knows a caller is held before it acts.
 */

/** How many looks a test takes before it gives up on a caller being held. */
const LOOK_TURNS = 100;

/** Looks until the seat service holds `wanted.count` callers, at most `wanted.turnsLeft` more times. */
async function lookUntil(
  world: SeatWorld,
  wanted: { readonly count: number; readonly turnsLeft: number },
): Promise<void> {
  const seen = await world.seats.waitCapacity({ timeoutMs: 0 });
  if ((seen.kind === "available" || seen.kind === "full") && seen.reading.waiters === wanted.count) {
    return;
  }
  if (wanted.turnsLeft === 0) {
    throw new Error(`the seat service never held ${wanted.count} caller(s): ${JSON.stringify(seen)}`);
  }
  await lookUntil(world, { count: wanted.count, turnsLeft: wanted.turnsLeft - 1 });
}

/** A deadline far past anything a test drives the clock through. */
export const WAIT_MS = 60_000;

/** How often the held callers' slots are asked of the host again (`seat-capacity-wait.service.ts`). */
export const CAPACITY_RECHECK_MS = 5000;

/** A caller waiting for a slot: what it was answered so far, and its answer when it comes. */
export interface HeldWait {
  answer(): CapacityWaitOutcome | undefined;
  readonly done: Promise<CapacityWaitOutcome>;
}

/** Starts a caller waiting for a slot, as a connection's `waitCapacity` does, and watches for its answer. */
export function startWait(world: SeatWorld, request: Partial<CapacityWaitRequest> = {}): HeldWait {
  let answered: CapacityWaitOutcome | undefined;
  const done = world.seats.waitCapacity({ timeoutMs: WAIT_MS, ...request }).then((outcome) => {
    answered = outcome;
    return outcome;
  });
  return { answer: (): CapacityWaitOutcome | undefined => answered, done };
}

/** A look that holds no one: what the admission test counts now, and how many callers are held. */
export async function look(world: SeatWorld): Promise<CapacityWaitOutcome> {
  return await world.seats.waitCapacity({ timeoutMs: 0 });
}

/** Looks until the seat service holds `count` callers. */
export async function untilHeld(world: SeatWorld, count: number): Promise<void> {
  await lookUntil(world, { count, turnsLeft: LOOK_TURNS });
}

/** Starts a caller at the ceiling and looks until the seat service holds it. */
export async function holdOne(world: SeatWorld): Promise<HeldWait> {
  const held = startWait(world);
  await untilHeld(world, 1);
  return held;
}

/** The answer a held caller gets when a slot opens, at a ceiling of one with no survivors, unless `reading` says. */
export function released(reading: Partial<CapacityReading> = {}): CapacityWaitOutcome {
  return {
    kind: "available",
    reading: { occupied: 0, survivors: 0, maxSeats: 1, isSurvivorSetKnown: true, waiters: 0, ...reading },
    hasWaited: true,
  };
}
