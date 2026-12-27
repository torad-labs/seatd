import { argumentsOf, rawField } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { type OrUnknown, objectOf, requireMember, requireString } from "./result-field-readers.ts";
import type { VerbSpec } from "./verb-spec.ts";

/**
 * `whoami`, whole: what it takes, what it answers, its line in the verb set's types and its spec, which
 * the protocol's table names in one line (docs/agent-integration.md section 4.1). A change to `whoami` is written
 * here.
 */

declare module "./verb-set.types.ts" {
  interface VerbShapes {
    readonly whoami: VerbShape<WhoamiArguments, WhoamiResult>;
  }
}

/**
 * Offered with `kind: true`, the reply names the kind of principal the caller is, so a seat named `host`
 * is told from the host. The first capability added after the port's list.
 */
const WHOAMI_KIND = "whoami-kind";
const WHOAMI_KIND_PLACE = 14;

/** The kinds a reply may name. An attach grant may not call `whoami`, so it is none of them. */
const WHOAMI_KINDS: readonly WhoamiKind[] = ["host", "role", "seat"];

/** The kind of principal a caller is, as `whoami` names it: the principal's own `kind`. */
export type WhoamiKind = "host" | "role" | "seat";

export interface WhoamiArguments {
  /** `kind: true`, behind `whoami-kind`: the reply names the caller's kind too. */
  readonly isKindAsked: boolean;
}

export interface WhoamiResult {
  /** A seat's name with no `seat:` prefix, `host`, or a role's name. */
  readonly seat: string;
  /**
   * Behind `whoami-kind`, and only when the call asked: which kind of principal the caller is. A kind
   * this build does not know reads as `unknown` (docs/agent-integration.md section 3.3).
   */
  readonly kind?: OrUnknown<WhoamiKind>;
}

/** `kind` is a boolean when present, and `null` is not one, as `subscribe`'s `exitDetail` is read. */
export function parseWhoami(args: JsonObject | undefined): ParseResult<WhoamiArguments> {
  const kind = rawField(argumentsOf(args), "kind");
  if (kind !== undefined && typeof kind !== "boolean") {
    return malformed("whoami kind must be a boolean");
  }
  return ok({ isKindAsked: kind === true });
}

export function readWhoamiResult(result: JsonValue): ParseResult<WhoamiResult> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  const seat = requireString(shape.value, "seat");
  if (!seat.ok) {
    return seat;
  }
  if (shape.value.kind === undefined) {
    return ok({ seat: seat.value });
  }
  const kind = requireMember(shape.value, "kind", { members: WHOAMI_KINDS });
  if (!kind.ok) {
    return kind;
  }
  return ok({ seat: seat.value, kind: kind.value });
}

/** Any principal but an attach grant may ask, and it names no seat: it answers the caller's own. */
export const WHOAMI_VERB: VerbSpec<WhoamiArguments, WhoamiResult> = {
  access: {
    callers: "everyone",
    attach: "never",
    web: "watch",
    mode: "observe",
    targetRelations: ["self"],
    isRealmFiltered: true,
  },
  waits: false,
  targetArgument: undefined,
  capability: undefined,
  addedCapabilities: [{ capability: WHOAMI_KIND, place: WHOAMI_KIND_PLACE, optIn: "kind" }],
  parseArguments: parseWhoami,
  readResult: readWhoamiResult,
};
