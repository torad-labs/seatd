import { isJsonObjectValue } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";

/*
 * The `pressure` section of a `status` reply: whether the seat's terminal would refuse input now, the input it
 * refused and how often the terminal holder dropped its output, counted since the seat's run began in this daemon.
 * The daemon sends it after every older field, and only when something in it is set, so a client built before it
 * reads the reply as it always did. Every member is left out when it has nothing to say. A malformed member is
 * refused rather than read as nothing, and so fails the whole status parse, deliberately: the section exists to warn,
 * and a lenient reading would silence it.
 */

/** Input refused for one reason, and how many writes it refused. */
interface StatusRefusedInput {
  /** The input refusal's reason, as the daemon names it (`holderBacklogged`, `holderLost`...). */
  readonly reason: string;
  readonly count: number;
}

interface StatusPressure {
  /** Why a keystroke written now would be refused; absent when it would be taken. */
  readonly inputBlocked?: string;
  /** Caller input the terminal refused since the run began, by reason, in the daemon's order; absent when none. */
  readonly inputRefused?: readonly StatusRefusedInput[];
  /** How often the terminal holder reported dropping output the daemon never received; absent when never. */
  readonly outputGaps?: number;
}

function isCount(value: JsonValue): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function readInputBlocked(section: JsonObject): ParseResult<string | undefined> {
  const value = section.inputBlocked;
  if (value === undefined || value === null) {
    return ok(undefined);
  }
  if (typeof value !== "string" || value.length === 0) {
    return malformed("pressure.inputBlocked must be a refusal reason");
  }
  return ok(value);
}

function readInputRefused(section: JsonObject): ParseResult<readonly StatusRefusedInput[]> {
  const value = section.inputRefused;
  if (value === undefined || value === null) {
    return ok([]);
  }
  if (!isJsonObjectValue(value)) {
    return malformed("pressure.inputRefused must be an object of counts");
  }
  const refused: StatusRefusedInput[] = [];
  for (const [reason, count] of Object.entries(value)) {
    if (!isCount(count)) {
      return malformed(`pressure.inputRefused.${reason} must be a count`);
    }
    if (count > 0) {
      refused.push({ reason, count });
    }
  }
  return ok(refused);
}

function readOutputGaps(section: JsonObject): ParseResult<number> {
  const value = section.outputGaps;
  if (value === undefined || value === null) {
    return ok(0);
  }
  if (!isCount(value)) {
    return malformed("pressure.outputGaps must be a count");
  }
  return ok(value);
}

/** The section with only its members that say something, as a field to spread; nothing when none does. */
function pressureOf(parts: {
  readonly inputBlocked: string | undefined;
  readonly inputRefused: readonly StatusRefusedInput[];
  readonly outputGaps: number;
}): { readonly pressure?: StatusPressure } {
  const pressure: {
    inputBlocked?: string;
    inputRefused?: readonly StatusRefusedInput[];
    outputGaps?: number;
  } = {};
  if (parts.inputBlocked !== undefined) {
    pressure.inputBlocked = parts.inputBlocked;
  }
  if (parts.inputRefused.length > 0) {
    pressure.inputRefused = parts.inputRefused;
  }
  if (parts.outputGaps > 0) {
    pressure.outputGaps = parts.outputGaps;
  }
  if (Object.keys(pressure).length === 0) {
    return {};
  }
  return { pressure };
}

/**
 * The reply's `pressure`, as a field to spread: nothing when it is absent, as from a daemon that predates it, or
 * when it says nothing.
 */
function readStatusPressure(result: JsonObject): ParseResult<{ readonly pressure?: StatusPressure }> {
  const value = result.pressure;
  if (value === undefined || value === null) {
    return ok({});
  }
  if (!isJsonObjectValue(value)) {
    return malformed("pressure must be an object");
  }
  const inputBlocked = readInputBlocked(value);
  if (!inputBlocked.ok) {
    return inputBlocked;
  }
  const inputRefused = readInputRefused(value);
  if (!inputRefused.ok) {
    return inputRefused;
  }
  const outputGaps = readOutputGaps(value);
  if (!outputGaps.ok) {
    return outputGaps;
  }
  return ok(
    pressureOf({
      inputBlocked: inputBlocked.value,
      inputRefused: inputRefused.value,
      outputGaps: outputGaps.value,
    }),
  );
}

/**
 * The `pressure` field as the daemon writes it, to spread after a reply's last field: nothing when the section has
 * nothing to say, so a quiet seat's reply is byte for byte what it was before the section existed.
 */
function statusPressureFields(pressure: StatusPressure | undefined): JsonObject {
  if (pressure === undefined) {
    return {};
  }
  const section: Record<string, JsonValue> = {};
  if (pressure.inputBlocked !== undefined) {
    section.inputBlocked = pressure.inputBlocked;
  }
  const refused = (pressure.inputRefused ?? []).filter((entry) => entry.count > 0);
  if (refused.length > 0) {
    // Built from entries, so a reason such as __proto__ stays a key.
    section.inputRefused = Object.fromEntries(refused.map((entry) => [entry.reason, entry.count]));
  }
  if (pressure.outputGaps !== undefined && pressure.outputGaps > 0) {
    section.outputGaps = pressure.outputGaps;
  }
  if (Object.keys(section).length === 0) {
    return {};
  }
  return { pressure: section };
}

export type { StatusPressure, StatusRefusedInput };
export { readStatusPressure, statusPressureFields };
