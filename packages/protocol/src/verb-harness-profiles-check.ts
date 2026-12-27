import type { JsonValue } from "./json-value.types.ts";
import { ok, type ParseResult } from "./protocol-result.ts";
import {
  objectOf,
  requireBoolean,
  requireString,
  requireStringArray,
  stringOrUndefined,
} from "./result-field-readers.ts";
import type { VerbSpec } from "./verb-spec.ts";
import { type NoArguments, parseNothing } from "./verbs-seat-or-nothing.ts";

/**
 * `harnessProfilesCheck` (docs/harness-profiles.md section 3): the running daemon reads its profiles file again,
 * exactly as a reload would, with its own environment and environment denylist, and says whether a reload would take
 * it, without taking it. `seatd doctor` asks it, so what the doctor says of the profiles is what the daemon would do.
 */

declare module "./verb-set.types.ts" {
  interface VerbShapes {
    readonly harnessProfilesCheck: VerbShape<NoArguments, HarnessProfilesCheckResult>;
  }
}

/** Offered behind this capability: the verb. */
const HARNESS_PROFILES_CHECK_CAPABILITY = "harness-profiles-check";
const CAPABILITY_PLACE = 40;

export interface HarnessProfilesCheckResult {
  /** The profiles file the daemon reads. */
  readonly file: string;
  /** Whether a reload would take the file now. */
  readonly isUsable: boolean;
  /** When usable: the providers the file adds, in its order. */
  readonly providers: readonly string[];
  /** When usable: what the daemon would warn of and ignore, each naming its profile. */
  readonly warnings: readonly string[];
  /**
   * When usable: the pipe seats' model switches in force, each line naming its source, and the state of each Splice
   * harness map a profile names. Empty from a daemon that predates them.
   */
  readonly switches: readonly string[];
  /** When not usable: why the daemon would keep the profiles it has, in its words. */
  readonly reason: string | undefined;
}

export function readHarnessProfilesCheckResult(result: JsonValue): ParseResult<HarnessProfilesCheckResult> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  const file = requireString(shape.value, "file");
  if (!file.ok) {
    return file;
  }
  const isUsable = requireBoolean(shape.value, "usable");
  if (!isUsable.ok) {
    return isUsable;
  }
  const providers = requireStringArray(shape.value, "providers");
  if (!providers.ok) {
    return providers;
  }
  const warnings = requireStringArray(shape.value, "warnings");
  if (!warnings.ok) {
    return warnings;
  }
  let switches: readonly string[] = [];
  if (shape.value.switches !== undefined) {
    const listed = requireStringArray(shape.value, "switches");
    if (!listed.ok) {
      return listed;
    }
    switches = listed.value;
  }
  return ok({
    file: file.value,
    isUsable: isUsable.value,
    providers: providers.value,
    warnings: warnings.value,
    switches,
    reason: stringOrUndefined(shape.value, "reason"),
  });
}

/** The host, a role or a seat may ask; it names no seat. */
export const HARNESS_PROFILES_CHECK_VERB: VerbSpec<NoArguments, HarnessProfilesCheckResult> = {
  access: {
    callers: "everyone",
    attach: "never",
    web: "control",
    mode: "observe",
    targetRelations: ["granted", "host"],
  },
  waits: false,
  targetArgument: undefined,
  capability: HARNESS_PROFILES_CHECK_CAPABILITY,
  addedCapabilities: [
    { capability: HARNESS_PROFILES_CHECK_CAPABILITY, place: CAPABILITY_PLACE, optIn: undefined },
  ],
  parseArguments: parseNothing,
  readResult: readHarnessProfilesCheckResult,
};
