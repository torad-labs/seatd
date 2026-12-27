import { withoutSeatdOwn } from "@seatd/protocol/seatd-environment";
import type { Environment } from "@seatd/protocol/variable-names";
import type { PipeSpawnResult } from "@seatd/protocol/verb-pipe-seat-results";

/*
 * The environment a pipe seat's program gets (docs/architecture.md section 2): the launcher's own, less seatd's
 * variables, plus the plan's. It is the same for the program the caller launched and for a program the launcher swaps
 * in when the model changes, so a replacement can never carry a seat's identity from outside into the seat.
 */

/**
 * The launcher's environment as the program gets it in a seat: as given, but for seatd's own variables, which the
 * environment contract names (`isSeatdOwnKey`): its authority, and every key of the former seat and attach families.
 */
function seatEnvOf(env: Environment, plan: PipeSpawnResult): Record<string, string> {
  return { ...withoutSeatdOwn(env), ...plan.env };
}

export { seatEnvOf };
