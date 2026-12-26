import { type QuiesceResult, readQuiesceResult } from "./verb-results-roster.ts";
import type { VerbSpec } from "./verb-spec.ts";
import { type NoArguments, parseNothing } from "./verbs-seat-or-nothing.ts";

/**
 * `quiesce`: the daemon stops taking work and waits for what it has in flight, before a release hands its seats
 * on. The host and the configured roles call it; it takes nothing and names no seat.
 */
export const QUIESCE_VERB: VerbSpec<NoArguments, QuiesceResult> = {
  access: {
    callers: "everyone",
    attach: "never",
    web: "control",
    mode: "admin",
    targetRelations: ["host"],
  },
  waits: false,
  targetArgument: undefined,
  capability: undefined,
  parseArguments: parseNothing,
  readResult: readQuiesceResult,
};
