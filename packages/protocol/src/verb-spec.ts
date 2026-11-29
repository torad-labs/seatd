import type { JsonObject, JsonValue } from "./json-value.types.ts";
import type { ParseResult } from "./protocol-result.ts";

/**
 * The class each verb carries (`server/VerbRegistry.kt:15-30`). Until November 11, 2026 it was how a
 * `seat:` principal was judged for the verb. Since then a seat has the host's rights, as a configured
 * role has, so the class decides no verdict; each comment says what it held a seat to.
 */
export const VERB_CLASS = {
  /** Was: a seat on its own seat or on no target. */
  ordinary: "ordinary",
  /** Was: a seat on its own seat only. */
  selfOnly: "selfOnly",
  /** Was: the host and the configured roles only. */
  reserved: "reserved",
  /** Any principal but an attach one, any target: `alive`. */
  anyPrincipalAnyTarget: "anyPrincipalAnyTarget",
  /** Any principal but an attach one, and it returns the caller's own identity: `whoami`. */
  anyPrincipalSelf: "anyPrincipalSelf",
} as const;

export type VerbClass = (typeof VERB_CLASS)[keyof typeof VERB_CLASS];

/**
 * The names of a verb's arguments that parse to text, one of which may name the seat the verb
 * addresses. Distributed over a union of argument shapes, so a spec read for any verb still names
 * an argument some verb has.
 */
export type TextArgumentOf<Arguments> = Arguments extends unknown
  ? { [Key in keyof Arguments]-?: Arguments[Key] extends string ? Key : never }[keyof Arguments]
  : never;

/**
 * A capability a verb's file adds to the hello after the port's list, and the place it takes there. The
 * hello's list grows only at its end (19-contracts.md section 3.1), so a capability names its place
 * rather than taking one from where its verb sits in the table: an addition to an early verb still comes
 * after every capability already sent. The port's list holds places 1 to 13, and each capability added
 * since takes the next free one. The table's test holds the places to one run with no gap and no repeat.
 */
export interface AddedCapability {
  readonly capability: string;
  /** Its place in the hello's list, counted from 1. */
  readonly place: number;
  /**
   * The argument a client sends as `true` to ask the verb for what the capability adds, once the hello
   * lists it: `@seatd/client` sends it on every call of the verb then. Undefined for a capability that
   * marks a verb, or an argument a caller sends of its own accord.
   */
  readonly optIn: string | undefined;
}

/** One verb's facts: everything the daemon, the client and the CLI read about it, written once. */
export interface VerbSpec<Arguments, Result> {
  readonly verbClass: VerbClass;
  /**
   * The argument that names the seat the verb addresses, which authorization judges an attach
   * principal against and which must be a canonical seat name, or undefined for a verb that
   * addresses none. `spawn` names the seat it makes rather than one it addresses, and the spawn
   * itself refuses a name that is not a seat name.
   */
  readonly targetArgument: TextArgumentOf<Arguments> | undefined;
  /** Some parsed variants address supplied evidence instead of a seat. Present targets are still validated. */
  readonly isTargetOptional?: boolean;
  /**
   * The capability whose presence in the hello says a daemon serves the verb, or undefined for a verb
   * every protocol 1 daemon serves. One the port's list lacks is in `addedCapabilities` too, which
   * gives its place (19-contracts.md section 3.1).
   */
  readonly capability: string | undefined;
  /**
   * The capabilities the verb's file adds to the hello, in the order it added them: the one that offers
   * the verb, when the port's list lacks it, then one for each later addition to the verb. Absent for a
   * verb the port's list already describes.
   */
  readonly addedCapabilities?: readonly AddedCapability[];
  parseArguments(args: JsonObject | undefined): ParseResult<Arguments>;
  /**
   * Turns a reply's `result` into the shape a caller reads. A failure here means the daemon sent
   * something this build does not understand, which is a protocol break rather than a bad request,
   * so the reasons name the reply.
   */
  readResult(result: JsonValue): ParseResult<Result>;
}
