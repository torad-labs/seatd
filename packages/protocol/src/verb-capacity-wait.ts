import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { ok, type ParseResult } from "./protocol-result.ts";
import {
  memberOrUnknown,
  type OrUnknown,
  objectOf,
  requireBoolean,
  requireNumber,
} from "./result-field-readers.ts";
import type { VerbShape as CapacityVerbShape } from "./verb-set.types.ts";
import type { VerbSpec } from "./verb-spec.ts";
import { parseWaitTimeout } from "./waits.ts";

/**
 * `waitCapacity`: answers once a spawn would be admitted, so a caller refused at the seat ceiling waits for a slot
 * instead of retrying on a timer. The daemon reads the admission test itself, and checks it and holds the caller in
 * one step, so an opening between the two is never missed. A hint, not a reservation: one opening answers every
 * caller waiting, and the next spawn decides. A caller whose connection closes is let go, and nothing is kept for it.
 */

declare module "./verb-set.types.ts" {
  interface VerbShapes {
    readonly waitCapacity: CapacityVerbShape<CapacityWaitArguments, CapacityWaitResult, true>;
  }
}

/** Its place in the hello, after `seat-done`. */
const CAPACITY_WAIT_PLACE = 49;

/** `available`: a spawn would be admitted now. `full`: the deadline came first, and none would be. */
type CapacityState = "available" | "full";

const CAPACITY_STATES: readonly CapacityState[] = ["available", "full"];

/** The counts every answer carries, as the admission test counted them when it was answered. */
interface CapacityCounts {
  readonly occupied: number;
  readonly survivors: number;
  readonly maxSeats: number;
  readonly waiters: number;
}

function readCounts(shape: JsonObject): ParseResult<CapacityCounts> {
  const occupied = requireNumber(shape, "occupied");
  if (!occupied.ok) {
    return occupied;
  }
  const survivors = requireNumber(shape, "survivors");
  if (!survivors.ok) {
    return survivors;
  }
  const maxSeats = requireNumber(shape, "maxSeats");
  if (!maxSeats.ok) {
    return maxSeats;
  }
  const waiters = requireNumber(shape, "waiters");
  if (!waiters.ok) {
    return waiters;
  }
  return ok({
    occupied: occupied.value,
    survivors: survivors.value,
    maxSeats: maxSeats.value,
    waiters: waiters.value,
  });
}

function parseCapacityWait(args: JsonObject | undefined): ParseResult<CapacityWaitArguments> {
  const timeoutMs = parseWaitTimeout(args);
  if (!timeoutMs.ok) {
    return timeoutMs;
  }
  return ok({ timeoutMs: timeoutMs.value });
}

function readCapacityWaitResult(result: JsonValue): ParseResult<CapacityWaitResult> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  const counts = readCounts(shape.value);
  if (!counts.ok) {
    return counts;
  }
  const hasWaited = requireBoolean(shape.value, "waited");
  if (!hasWaited.ok) {
    return hasWaited;
  }
  const isSurvivorSetKnown = requireBoolean(shape.value, "survivorsKnown");
  if (!isSurvivorSetKnown.ok) {
    return isSurvivorSetKnown;
  }
  return ok({
    state: memberOrUnknown(shape.value, "state", { members: CAPACITY_STATES }),
    ...counts.value,
    isSurvivorSetKnown: isSurvivorSetKnown.value,
    hasWaited: hasWaited.value,
  });
}

/** The hello lists it when the daemon serves `waitCapacity`. */
export const CAPACITY_WAIT_CAPABILITY = "capacity-wait";

/**
 * A waiting verb's deadline (docs/agent-integration.md, Waiting verbs): 0 to `MAX_WAIT_MS`, that when absent. A caller
 * that must wait longer, as `seatd wait --capacity` does, asks again. A deadline of 0 only looks.
 */
export interface CapacityWaitArguments {
  readonly timeoutMs: number;
}

/** What the daemon counted as it answered. */
export interface CapacityWaitResult {
  /** A state a newer daemon added reads as `unknown`, which a caller treats as no slot. */
  readonly state: OrUnknown<CapacityState>;
  /** This daemon's seats that hold a slot: spawning, live, killing, exited with a scope not yet proven empty, stuck. */
  readonly occupied: number;
  /** Prior-generation seat scopes still alive on the host, which hold slots too. */
  readonly survivors: number;
  readonly maxSeats: number;
  /** False while no survivor scan has answered: an unknown set is never open, and `survivors` is the last known. */
  readonly isSurvivorSetKnown: boolean;
  /** True when the daemon held the caller until a slot opened, false when it answered at once. */
  readonly hasWaited: boolean;
  /** How many other callers the daemon held waiting for a slot as it answered this one. */
  readonly waiters: number;
}

/** Whoever may spawn may wait for a slot: any principal but an attach one. It names no seat. */
export const CAPACITY_WAIT_VERB: VerbSpec<CapacityWaitArguments, CapacityWaitResult, true> = {
  access: {
    callers: "everyone",
    attach: "never",
    web: "control",
    mode: "observe",
    targetRelations: ["granted", "host"],
  },
  waits: true,
  targetArgument: undefined,
  capability: CAPACITY_WAIT_CAPABILITY,
  addedCapabilities: [{ capability: CAPACITY_WAIT_CAPABILITY, place: CAPACITY_WAIT_PLACE, optIn: undefined }],
  parseArguments: parseCapacityWait,
  readResult: readCapacityWaitResult,
};
