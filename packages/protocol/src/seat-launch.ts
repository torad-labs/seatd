import { isJsonObjectValue } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { numberOrUndefined, stringOrUndefined } from "./result-field-readers.ts";

/*
 * A seat's `launch` section, which `seatInfo` and `status` append after every field a client built before it reads
 * (docs/agent-integration.md section 3.1): what the seat runs, in which folder, who asked for it, and since when. A seat whose
 * program draws nothing, such as a headless `claude --print`, can still be told apart by it. The argv is held to a
 * budget, since an argument can be a whole prompt: the arguments are kept whole while they fit, the one that does not
 * is cut, the rest are left out, and `isArgvCut` says so.
 */

/** The first and last code unit that opens a surrogate pair, which a cut must not leave alone. */
const HIGH_SURROGATE_FIRST = 0xd8_00;
const HIGH_SURROGATE_LAST = 0xdb_ff;

/** `text`'s first `units` code units, one fewer when the last would split a surrogate pair. */
function headOf(text: string, units: number): string {
  let end = Math.max(0, units);
  const last = text.charCodeAt(end - 1);
  if (end > 0 && end < text.length && last >= HIGH_SURROGATE_FIRST && last <= HIGH_SURROGATE_LAST) {
    end -= 1;
  }
  return text.slice(0, end);
}

function stringsOrUndefined(value: JsonValue | undefined): readonly string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const strings: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") {
      return undefined;
    }
    strings.push(entry);
  }
  return strings;
}

/** The most UTF-16 code units the argv's arguments take on the wire together, the cut marker included. */
export const MAX_LAUNCH_ARGV_UNITS = 4096;

/** Ends an argument the budget cut. */
export const LAUNCH_ARGUMENT_CUT_MARKER = "…";

export interface SeatLaunchSection {
  /** The program and its arguments as executed; undefined while the seat's process does not exist yet. */
  readonly argv: readonly string[] | undefined;
  /** Whether the argv was held to `MAX_LAUNCH_ARGV_UNITS`, so that it is not all here. */
  readonly isArgvCut: boolean;
  /** The folder the program was launched in. */
  readonly workDir: string;
  /** Who asked for the launch: `host`, a role's name or `seat:<name>`; undefined when the daemon does not know. */
  readonly requester: string | undefined;
  /** When the process started, epoch milliseconds; undefined until it has. */
  readonly startedAt: number | undefined;
}

/** What the daemon knows of a launch, before its argv is held to the budget. */
export type SeatLaunchFacts = Omit<SeatLaunchSection, "isArgvCut">;

/** The argv within the budget, and whether anything of it was cut. */
export function boundedArgv(argv: readonly string[]): { readonly argv: string[]; readonly isCut: boolean } {
  const kept: string[] = [];
  let used = 0;
  for (const argument of argv) {
    if (used + argument.length > MAX_LAUNCH_ARGV_UNITS) {
      const room = MAX_LAUNCH_ARGV_UNITS - used - LAUNCH_ARGUMENT_CUT_MARKER.length;
      if (room > 0) {
        kept.push(`${headOf(argument, room)}${LAUNCH_ARGUMENT_CUT_MARKER}`);
      }
      return { argv: kept, isCut: true };
    }
    kept.push(argument);
    used += argument.length;
  }
  return { argv: kept, isCut: false };
}

/** The section as the daemon sends it, or null for a seat it has no launch for. */
export function writeSeatLaunchSection(facts: SeatLaunchFacts | undefined): JsonValue {
  if (facts === undefined) {
    return null;
  }
  let argv: JsonValue = null;
  let isArgvCut = false;
  if (facts.argv !== undefined) {
    ({ argv, isCut: isArgvCut } = boundedArgv(facts.argv));
  }
  return {
    argv,
    isArgvCut,
    workDir: facts.workDir,
    requester: facts.requester ?? null,
    startedAt: facts.startedAt ?? null,
  };
}

/**
 * The `launch` section of a reply: undefined from a daemon that predates it, for a seat it has no launch for, and for
 * a section this build cannot read, which is never taken for a malformed reply, as an appended field is read
 * (docs/agent-integration.md section 3.3).
 */
export function readSeatLaunchSection(result: JsonObject): SeatLaunchSection | undefined {
  const section = result.launch;
  if (section === undefined || !isJsonObjectValue(section)) {
    return undefined;
  }
  const workDir = stringOrUndefined(section, "workDir");
  if (workDir === undefined) {
    return undefined;
  }
  return {
    argv: stringsOrUndefined(section.argv),
    isArgvCut: section.isArgvCut === true,
    workDir,
    requester: stringOrUndefined(section, "requester"),
    startedAt: numberOrUndefined(section, "startedAt"),
  };
}
