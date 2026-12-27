import { argumentsOf, strictOptionalStringArrayField } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { type ResourceUse, readResourceUse } from "./resource-use.ts";
import { isNumber, objectOf, requireNullable, requireString } from "./result-field-readers.ts";
import type { VerbShape as SeatUsageVerbShape } from "./verb-set.types.ts";
import type { VerbSpec } from "./verb-spec.ts";

/**
 * `seatUsage`, whole: what it takes and answers, its line in the verb set's types and its spec (docs/agent-integration.md,
 * 28-seat-groups.md). It reads what each seat's own scope uses, as `groupStatus` reads a group's, for a seat in a group
 * and a seat in none alike.
 */

declare module "./verb-set.types.ts" {
  interface VerbShapes {
    readonly seatUsage: SeatUsageVerbShape<SeatUsageArguments, SeatUsageResult>;
  }
}

const CAPABILITY_PLACE = 33;

const SEAT_USAGE_CAPABILITY = "seat-usage";

/** The seats to answer for, or every seat the daemon runs when none is named. */
interface SeatUsageArguments {
  readonly seats?: readonly string[];
}

/** What a seat's own scope uses now, and the memory caps the scope holds. */
interface SeatScopeUsage extends ResourceUse {
  readonly seat: string;
  readonly scope: string;
  /** The scope's `memory.high` and `memory.max` in bytes, null where it holds none. */
  readonly memoryHigh: number | null;
  readonly memoryMax: number | null;
}

/** A seat whose figures could not be read: it runs in no scope, has exited, or its scope cannot be read. */
interface SeatUsageGap {
  readonly seat: string;
  readonly reason: string;
}

type SeatUsage = SeatScopeUsage | SeatUsageGap;

interface SeatUsageResult {
  readonly seats: readonly SeatUsage[];
  /**
   * `summed`, sent only by a host whose containment keeps no account of a seat's use (macOS): its figures are added
   * up over the processes alive now, so CPU time falls when one exits. Absent, the host's containment keeps the account.
   */
  readonly accounting?: "summed";
}

function parseSeatUsage(args: JsonObject | undefined): ParseResult<SeatUsageArguments> {
  const seats = strictOptionalStringArrayField(argumentsOf(args), "seats");
  if (!seats.ok) {
    return seats;
  }
  if (seats.value === undefined) {
    return ok({});
  }
  return ok({ seats: seats.value });
}

function readFigures(reply: JsonObject, seat: string): ParseResult<SeatScopeUsage> {
  const scope = requireString(reply, "scope");
  if (!scope.ok) {
    return scope;
  }
  const use = readResourceUse(reply);
  if (!use.ok) {
    return use;
  }
  const memoryHigh = requireNullable(reply, "memoryHigh", { isValue: isNumber });
  if (!memoryHigh.ok) {
    return memoryHigh;
  }
  const memoryMax = requireNullable(reply, "memoryMax", { isValue: isNumber });
  if (!memoryMax.ok) {
    return memoryMax;
  }
  return ok({
    seat,
    scope: scope.value,
    ...use.value,
    memoryHigh: memoryHigh.value ?? null,
    memoryMax: memoryMax.value ?? null,
  });
}

function readSeatUsage(value: JsonValue): ParseResult<SeatUsage> {
  const shape = objectOf(value);
  if (!shape.ok) {
    return shape;
  }
  const seat = requireString(shape.value, "seat");
  if (!seat.ok) {
    return seat;
  }
  if (shape.value.reason !== undefined) {
    const reason = requireString(shape.value, "reason");
    if (!reason.ok) {
      return reason;
    }
    return ok({ seat: seat.value, reason: reason.value });
  }
  return readFigures(shape.value, seat.value);
}

function readSeatUsageResult(result: JsonValue): ParseResult<SeatUsageResult> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  const raw = shape.value.seats;
  if (!Array.isArray(raw)) {
    return malformed("reply has no seats");
  }
  const seats: SeatUsage[] = [];
  for (const element of raw) {
    const usage = readSeatUsage(element);
    if (!usage.ok) {
      return usage;
    }
    seats.push(usage.value);
  }
  const { accounting } = shape.value;
  if (accounting === undefined) {
    return ok({ seats });
  }
  if (accounting !== "summed") {
    return malformed("reply's accounting is not summed");
  }
  return ok({ seats, accounting });
}

function isSeatUsageGap(usage: SeatUsage): usage is SeatUsageGap {
  return "reason" in usage;
}

/** Names no seat it addresses, so an attach principal, which may act only on its own seat, is refused it. */
const SEAT_USAGE_VERB: VerbSpec<SeatUsageArguments, SeatUsageResult> = {
  access: {
    callers: "everyone",
    attach: "never",
    web: "control",
    mode: "observe",
    targetRelations: ["self", "owned-child", "granted"],
  },
  waits: false,
  targetArgument: undefined,
  capability: SEAT_USAGE_CAPABILITY,
  addedCapabilities: [{ capability: SEAT_USAGE_CAPABILITY, place: CAPABILITY_PLACE, optIn: undefined }],
  parseArguments: parseSeatUsage,
  readResult: readSeatUsageResult,
};

export type { SeatScopeUsage, SeatUsage, SeatUsageArguments, SeatUsageGap, SeatUsageResult };
export { isSeatUsageGap, SEAT_USAGE_CAPABILITY, SEAT_USAGE_VERB };
