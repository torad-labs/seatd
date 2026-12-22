import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import type { CommandTokens } from "./command-tokens.policy.ts";
import { parseSizeBytes } from "./memory-size.policy.ts";

/*
 * `subscribe --memory-below <size> [--memory-recovered <size>]`: told once when the host's available memory drops
 * below the first level, and once when it is back at the second. The second is always the higher, so memory that
 * hovers around one value is not told of over and over.
 */

/** Without `--memory-recovered`, memory has recovered once a tenth more than the low level is available. */
const DEFAULT_RECOVERY_RATIO = 1.1;

/** The flags only a seat's, a group's or the fleet's events take. */
const SEAT_EVENT_FLAGS = ["--silent-for", "--events", "--requester"] as const;

/** The two levels of a memory watch, in bytes, `recoveredBytes` always above `belowBytes`. */
export interface MemoryLevels {
  readonly belowBytes: number;
  readonly recoveredBytes: number;
}

/** The levels the flags name, or undefined when they ask for no memory watch. */
export function parseMemoryLevels(tokens: CommandTokens): Result<MemoryLevels | undefined, string> {
  const below = tokens.values.get("--memory-below");
  const recovered = tokens.values.get("--memory-recovered");
  if (below === undefined) {
    if (recovered !== undefined) {
      return err("subscribe --memory-recovered needs --memory-below <size>");
    }
    return ok(undefined);
  }
  if (tokens.switches.has("--assessed") || SEAT_EVENT_FLAGS.some((flag) => tokens.values.has(flag))) {
    return err("subscribe --memory-below follows the host's memory; it takes no flag about a seat's events");
  }
  const belowBytes = parseSizeBytes(below, "--memory-below");
  if (!belowBytes.ok) {
    return belowBytes;
  }
  if (recovered === undefined) {
    return ok({
      belowBytes: belowBytes.value,
      recoveredBytes: Math.ceil(belowBytes.value * DEFAULT_RECOVERY_RATIO),
    });
  }
  const recoveredBytes = parseSizeBytes(recovered, "--memory-recovered");
  if (!recoveredBytes.ok) {
    return recoveredBytes;
  }
  if (recoveredBytes.value <= belowBytes.value) {
    return err("--memory-recovered must be above --memory-below");
  }
  return ok({ belowBytes: belowBytes.value, recoveredBytes: recoveredBytes.value });
}
