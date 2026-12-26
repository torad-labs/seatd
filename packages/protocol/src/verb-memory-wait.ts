import { argumentsOf, rawField } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import {
  isNumber,
  objectOf,
  requireBoolean,
  requireNullable,
  requireNumber,
} from "./result-field-readers.ts";
import type { VerbShape as MemoryVerbShape } from "./verb-set.types.ts";
import type { VerbSpec } from "./verb-spec.ts";
import { parseWaitTimeout } from "./waits.ts";

/**
 * `waitMemory`: answers once the host's available memory is on the asked side of a level, so a program can put work
 * off before the host runs out instead of polling for it. The level is `belowBytes`, met when less than that is
 * available, or `atLeastBytes`, met when that much or more is. A caller that wants each crossing told once asks for
 * the two in turn, with the second level above the first, as `seatd subscribe --memory-below` does. It reports only:
 * the daemon stops, slows or ranks nothing by it.
 */

declare module "./verb-set.types.ts" {
  interface VerbShapes {
    readonly waitMemory: MemoryVerbShape<MemoryWaitArguments, MemoryWaitResult, true>;
  }
}

/** Its place in the hello, after `delivery-state-wait`. */
const MEMORY_WAIT_PLACE = 63;

const BELOW = "belowBytes";
const AT_LEAST = "atLeastBytes";

function levelBytes(value: JsonValue, key: string): ParseResult<number> {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    return malformed(`waitMemory ${key} must be a whole number of bytes above 0`);
  }
  return ok(value);
}

function parseLevel(fields: JsonObject): ParseResult<MemoryLevel> {
  const below = rawField(fields, BELOW);
  const atLeast = rawField(fields, AT_LEAST);
  if (below !== undefined && atLeast === undefined) {
    const bytes = levelBytes(below, BELOW);
    if (!bytes.ok) {
      return bytes;
    }
    return ok({ side: "below", bytes: bytes.value });
  }
  if (atLeast !== undefined && below === undefined) {
    const bytes = levelBytes(atLeast, AT_LEAST);
    if (!bytes.ok) {
      return bytes;
    }
    return ok({ side: "atLeast", bytes: bytes.value });
  }
  return malformed(`waitMemory takes one of ${BELOW} and ${AT_LEAST}`);
}

function parseMemoryWait(args: JsonObject | undefined): ParseResult<MemoryWaitArguments> {
  const level = parseLevel(argumentsOf(args));
  if (!level.ok) {
    return level;
  }
  const timeoutMs = parseWaitTimeout(args);
  if (!timeoutMs.ok) {
    return timeoutMs;
  }
  return ok({ level: level.value, timeoutMs: timeoutMs.value });
}

function readMemoryWaitResult(result: JsonValue): ParseResult<MemoryWaitResult> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  const isMet = requireBoolean(shape.value, "met");
  if (!isMet.ok) {
    return isMet;
  }
  const availableBytes = requireNumber(shape.value, "availableBytes");
  if (!availableBytes.ok) {
    return availableBytes;
  }
  const totalBytes = requireNullable(shape.value, "totalBytes", { isValue: isNumber });
  if (!totalBytes.ok) {
    return totalBytes;
  }
  const hasWaited = requireBoolean(shape.value, "waited");
  if (!hasWaited.ok) {
    return hasWaited;
  }
  return ok({
    isMet: isMet.value,
    availableBytes: availableBytes.value,
    totalBytes: totalBytes.value,
    hasWaited: hasWaited.value,
  });
}

/** The hello lists it when the daemon serves `waitMemory`. A host with no figure to give refuses the verb itself. */
export const MEMORY_WAIT_CAPABILITY = "memory-wait";

/** The level a caller waits for: `below`, less than `bytes` available, or `atLeast`, that much or more. */
export interface MemoryLevel {
  readonly side: "below" | "atLeast";
  readonly bytes: number;
}

/** A waiting verb's deadline: 0 to `MAX_WAIT_MS`, that when absent. A deadline of 0 only looks. */
export interface MemoryWaitArguments {
  readonly level: MemoryLevel;
  readonly timeoutMs: number;
}

export interface MemoryWaitResult {
  /** False when the deadline came first. */
  readonly isMet: boolean;
  /** The host's available memory as the daemon answered: the kernel's estimate, not its free memory. */
  readonly availableBytes: number;
  /** All the host's memory; undefined, null on the wire, where the host does not say. */
  readonly totalBytes: number | undefined;
  /** True when the daemon held the caller, false when it answered at once. */
  readonly hasWaited: boolean;
}

/** The arguments as they travel. */
export function writeMemoryWait(args: MemoryWaitArguments): JsonObject {
  if (args.level.side === "below") {
    return { [BELOW]: args.level.bytes, timeoutMs: args.timeoutMs };
  }
  return { [AT_LEAST]: args.level.bytes, timeoutMs: args.timeoutMs };
}

/** Any principal but an attach one may ask. It names no seat, and no browser has a use for it. */
export const MEMORY_WAIT_VERB: VerbSpec<MemoryWaitArguments, MemoryWaitResult, true> = {
  access: {
    callers: "everyone",
    attach: "never",
    web: "never",
    mode: "observe",
    targetRelations: ["granted", "host"],
  },
  waits: true,
  targetArgument: undefined,
  capability: MEMORY_WAIT_CAPABILITY,
  addedCapabilities: [{ capability: MEMORY_WAIT_CAPABILITY, place: MEMORY_WAIT_PLACE, optIn: undefined }],
  parseArguments: parseMemoryWait,
  readResult: readMemoryWaitResult,
};
