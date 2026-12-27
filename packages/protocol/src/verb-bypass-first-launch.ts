import { argumentsOf, requireStringField } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { objectOf } from "./result-field-readers.ts";
import type { VerbSpec } from "./verb-spec.ts";

/**
 * `bypassOnFirstLaunch` (docs/architecture.md section 3): a session's one-shot fact, set through seatd's own
 * interface, that its first launch matching the session is to run in bypass. The daemon holds it in memory
 * for ten minutes, hands it to the next `pipeSpawn` whose launch matches, and forgets it there. What
 * matching is, and why the flag goes on the program's argv at the first launch only, is in
 * `docs/architecture.md`.
 */

declare module "./verb-set.types.ts" {
  interface VerbShapes {
    readonly bypassOnFirstLaunch: VerbShape<BypassFirstLaunchArguments, BypassFirstLaunchResult>;
  }
}

/** Offered behind this capability: the verb, and the plan field it may add to a `pipeSpawn` answer. */
const FIRST_LAUNCH_BYPASS_CAPABILITY = "first-launch-bypass";
const CAPABILITY_PLACE = 39;

/** How long a session's id may be, as `whoami`'s seat bound is a length and not a shape. */
const MAX_SESSION_LENGTH = 256;

export interface BypassFirstLaunchArguments {
  /** The session the fact is about: Desktop's `local_` id, or the id a `--resume` names. */
  readonly session: string;
}

/** The fact is recorded; the answer says nothing more. */
export type BypassFirstLaunchResult = Readonly<Record<string, never>>;

export function parseBypassFirstLaunch(
  args: JsonObject | undefined,
): ParseResult<BypassFirstLaunchArguments> {
  const session = requireStringField(argumentsOf(args), "session");
  if (!session.ok) {
    return session;
  }
  if (session.value.length === 0 || session.value.length > MAX_SESSION_LENGTH) {
    return malformed(`bypassOnFirstLaunch session must be 1 to ${MAX_SESSION_LENGTH} characters`);
  }
  return ok({ session: session.value });
}

export function readBypassFirstLaunchResult(result: JsonValue): ParseResult<BypassFirstLaunchResult> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  return ok({});
}

/** The host, a role or a seat may record the fact; it names no seat, so it takes no target. */
export const BYPASS_FIRST_LAUNCH_VERB: VerbSpec<BypassFirstLaunchArguments, BypassFirstLaunchResult> = {
  access: {
    callers: "everyone",
    attach: "never",
    web: "control",
    mode: "admin",
    targetRelations: ["host"],
  },
  waits: false,
  targetArgument: undefined,
  capability: FIRST_LAUNCH_BYPASS_CAPABILITY,
  addedCapabilities: [
    { capability: FIRST_LAUNCH_BYPASS_CAPABILITY, place: CAPABILITY_PLACE, optIn: undefined },
  ],
  parseArguments: parseBypassFirstLaunch,
  readResult: readBypassFirstLaunchResult,
};
