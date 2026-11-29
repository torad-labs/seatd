import type { Environment } from "@seatd/protocol/variable-names";
import type { PipeSpawnResult } from "@seatd/protocol/verb-pipe-seat-results";

/*
 * The environment a pipe seat's program gets (32-pipe-seats.md section 2): the launcher's own, less seatd's
 * variables, plus the plan's. It is the same for the program the caller launched and for a program the launcher swaps
 * in when the model changes, so a replacement can never carry a seat's identity from outside into the seat.
 */

/** The variables seatd sets alone, which a program started from inside a seat would otherwise carry over. */
const SEAT_IDENTITY_NAMES = new Set([
  "TORAD_SEAT",
  "TORAD_SEAT_TOKEN",
  "TORAD_SEAT_MODEL",
  "TORAD_ATTACH_TOKEN",
]);
const SEATD_PREFIXES = ["SEATD_", "TORAD_FLEET_", "TORAD_SEATD_", "TORAD_SEAT_MEMORY_", "TORAD_ATTACH_"];

/** The launcher's environment as the program gets it in a seat: as given, but for seatd's own variables. */
function seatEnvOf(env: Environment, plan: PipeSpawnResult): Record<string, string> {
  const kept = Object.entries(env).filter(
    (entry): entry is [string, string] =>
      entry[1] !== undefined &&
      !SEAT_IDENTITY_NAMES.has(entry[0]) &&
      !SEATD_PREFIXES.some((prefix) => entry[0].startsWith(prefix)),
  );
  return { ...Object.fromEntries(kept), ...plan.env };
}

export { seatEnvOf };
