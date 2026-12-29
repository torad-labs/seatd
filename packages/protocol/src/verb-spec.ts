import { isJsonObjectValue } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import type { ParseResult } from "./protocol-result.ts";
import type { BindingMode, RealmRefusal, TargetRelation } from "./realm-access.types.ts";

const BINDING_MODES: ReadonlySet<string> = new Set([
  "observe",
  "shared-service",
  "partitioned",
  "exclusive",
  "admin",
]);

/** Whether a string is one of the five K2 binding modes. */
function isBindingMode(value: string): value is BindingMode {
  return BINDING_MODES.has(value);
}

/** Reads an optional structured `realmRefusal` object from a wire frame or reply. */
function readRealmRefusal(frame: JsonObject): RealmRefusal | undefined {
  const raw = frame.realmRefusal;
  if (!isJsonObjectValue(raw)) {
    return undefined;
  }
  const { heldRealm, requiredMode, target, howToGrant } = raw;
  if (
    typeof heldRealm !== "string" ||
    typeof requiredMode !== "string" ||
    (requiredMode !== "host" && !isBindingMode(requiredMode)) ||
    typeof target !== "string" ||
    typeof howToGrant !== "string"
  ) {
    return undefined;
  }
  return { heldRealm, requiredMode, target, howToGrant };
}

/**
 * Who may call a verb, decided once on the verb's own row of the table (`verbs.ts`). Every place that admits a
 * call reads it there and keeps no list of verbs of its own: the daemon's authorization judges a role, a seat,
 * a scoped realm and an attach token by it, and the browser gateway forwards by it. A row without it does not
 * compile, so no verb is open anywhere until its row says so. The host in the Root Realm may call every verb.
 */
type VerbAccess =
  | {
      readonly callers: "hostOnly";
      readonly attach: "never";
      readonly web: "never";
      readonly mode: "admin";
      readonly targetRelations: readonly ["host"];
    }
  | {
      readonly callers: "everyone";
      readonly launcher?: "register" | "report" | "input";
      readonly attach: "ownSeat" | "never";
      readonly web: "watch" | "control" | "never";
      readonly mode: BindingMode;
      readonly targetRelations: readonly TargetRelation[];
      /** True only for untargeted observe verbs whose handler filters output to the caller's realm or self. */
      readonly isRealmFiltered?: true;
    };

const SELF_OR_GRANTED: readonly TargetRelation[] = ["self", "owned-child", "granted"];
const CHILD_OR_GRANTED: readonly TargetRelation[] = ["owned-child", "granted"];
const GRANTED_OR_HOST: readonly TargetRelation[] = ["granted", "host"];

/** The K2 access presets the verbs' rows share. */
const CORE_VERB_ACCESS: {
  readonly observeWatch: VerbAccess;
  readonly observeWatchFiltered: VerbAccess;
  readonly observeOwn: VerbAccess;
  readonly observeControl: VerbAccess;
  readonly observeOwnControl: VerbAccess;
  readonly observeGranted: VerbAccess;
  readonly exclusiveOwn: VerbAccess;
  readonly exclusiveSelf: VerbAccess;
  readonly exclusiveChild: VerbAccess;
  readonly partitionedChild: VerbAccess;
  readonly sharedSelf: VerbAccess;
  readonly adminHost: VerbAccess;
} = {
  observeWatch: {
    callers: "everyone",
    attach: "never",
    web: "watch",
    mode: "observe",
    targetRelations: SELF_OR_GRANTED,
  },
  observeWatchFiltered: {
    callers: "everyone",
    attach: "never",
    web: "watch",
    mode: "observe",
    targetRelations: SELF_OR_GRANTED,
    isRealmFiltered: true,
  },
  observeOwn: {
    callers: "everyone",
    attach: "ownSeat",
    web: "watch",
    mode: "observe",
    targetRelations: SELF_OR_GRANTED,
  },
  observeControl: {
    callers: "everyone",
    attach: "never",
    web: "control",
    mode: "observe",
    targetRelations: SELF_OR_GRANTED,
  },
  observeOwnControl: {
    callers: "everyone",
    attach: "ownSeat",
    web: "control",
    mode: "observe",
    targetRelations: SELF_OR_GRANTED,
  },
  observeGranted: {
    callers: "everyone",
    attach: "never",
    web: "control",
    mode: "observe",
    targetRelations: GRANTED_OR_HOST,
  },
  exclusiveOwn: {
    callers: "everyone",
    attach: "ownSeat",
    web: "control",
    mode: "exclusive",
    targetRelations: SELF_OR_GRANTED,
  },
  exclusiveSelf: {
    callers: "everyone",
    attach: "never",
    web: "control",
    mode: "exclusive",
    targetRelations: SELF_OR_GRANTED,
  },
  exclusiveChild: {
    callers: "everyone",
    attach: "never",
    web: "control",
    mode: "exclusive",
    targetRelations: CHILD_OR_GRANTED,
  },
  partitionedChild: {
    callers: "everyone",
    attach: "never",
    web: "control",
    mode: "partitioned",
    targetRelations: CHILD_OR_GRANTED,
  },
  sharedSelf: {
    callers: "everyone",
    attach: "never",
    web: "control",
    mode: "shared-service",
    targetRelations: SELF_OR_GRANTED,
  },
  adminHost: {
    callers: "everyone",
    attach: "never",
    web: "control",
    mode: "admin",
    targetRelations: ["host"],
  },
};

/**
 * The names of a verb's arguments that parse to text, one of which may name the seat the verb
 * addresses. Distributed over a union of argument shapes, so a spec read for any verb still names
 * an argument some verb has.
 */
type TextArgumentOf<Arguments> = Arguments extends unknown
  ? { [Key in keyof Arguments]-?: Arguments[Key] extends string ? Key : never }[keyof Arguments]
  : never;

/**
 * A capability a verb's file adds to the hello after the port's list, and the place it takes there.
 */
interface AddedCapability {
  readonly capability: string;
  /** Its place in the hello's list, counted from 1. */
  readonly place: number;
  /** The argument whose `true` asks for it, when a call must. */
  readonly optIn?: string;
}

/** One verb's facts: everything the daemon, the client and the CLI read about it, written once. */
interface VerbSpec<Arguments, Result, Waits extends boolean = false> {
  /** Who may call it, and what the browser gateway forwards. */
  readonly access: VerbAccess;
  readonly waits: Waits;
  readonly targetArgument: TextArgumentOf<Arguments> | undefined;
  /** Some parsed variants address supplied evidence instead of a seat. Present targets are still validated. */
  readonly isTargetOptional?: boolean;
  readonly capability: string | undefined;
  readonly addedCapabilities?: readonly AddedCapability[];
  parseArguments(args: JsonObject | undefined): ParseResult<Arguments>;
  readResult(result: JsonValue): ParseResult<Result>;
}

export type { BindingMode, RealmRefusal, TargetRelation } from "./realm-access.types.ts";
export type { AddedCapability, TextArgumentOf, VerbAccess, VerbSpec };
export { CORE_VERB_ACCESS, isBindingMode, readRealmRefusal };
