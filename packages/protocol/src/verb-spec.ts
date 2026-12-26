import type { JsonObject, JsonValue } from "./json-value.types.ts";
import type { ParseResult } from "./protocol-result.ts";

/**
 * Who may call a verb, decided once on the verb's own row of the table (`verbs.ts`). Every place that admits a
 * call reads it there and keeps no list of verbs of its own: the daemon's authorization judges a role, a seat
 * and an attach token by it, and the browser gateway forwards by it. A row without it does not compile, so no
 * verb is open anywhere until its row says so. The host may call every verb.
 *
 * - `callers`: `everyone` is the host, every configured role and every seat, each on any seat; `hostOnly` is the
 *   host alone.
 * - `attach`: `ownSeat` lets an attach token call the verb on the one seat it was minted for; `never` refuses it.
 * - `web`: what the browser gateway forwards: `watch` under a watch grant and a control grant, `control` under a
 *   control grant only, `never` under neither. A host-only verb is never forwarded and never open to an attach
 *   token: the gateway may present the host's own token, and a browser grant is not the local owner's consent.
 */
export type VerbAccess =
  | { readonly callers: "hostOnly"; readonly attach: "never"; readonly web: "never" }
  | {
      readonly callers: "everyone";
      readonly launcher?: "register" | "report" | "input";
      readonly attach: "ownSeat" | "never";
      readonly web: "watch" | "control" | "never";
    };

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
export interface VerbSpec<Arguments, Result, Waits extends boolean = false> {
  /** Who may call it, and what the browser gateway forwards. */
  readonly access: VerbAccess;
  /**
   * Whether its answer waits (09-wire-protocol.md, Waiting verbs). The daemon ends a waiting verb's wait when the
   * connection that asked drops, and takes for it only a handler handed that connection's lifetime. The table's
   * type holds each row to the verb's line in `VerbShapes`, which says the same.
   */
  readonly waits: Waits;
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
