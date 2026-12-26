import type { VerbName } from "@seatd/protocol/verb-set.types";
import { verbSpecOf } from "@seatd/protocol/verbs";
import type { AuthorizationRequest } from "#features/access/authorization.types.ts";
import type { Principal } from "#kernel/principal.ts";
import type { CallerRealm } from "#kernel/realm.types.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";

/** Whether a verb names a seat it addresses, which authorization judges, as the protocol's table says. */
export function needsSeatTarget(verb: VerbName, parsed?: unknown): boolean {
  const spec = verbSpecOf(verb);
  if (spec.targetArgument === undefined) {
    return false;
  }
  if (spec.isTargetOptional && typeof parsed === "object" && parsed !== null) {
    return Object.hasOwn(parsed, spec.targetArgument);
  }
  return true;
}

/**
 * The text a parsed (or raw) argument object carries in the argument the protocol's table names as
 * the verb's target, or the empty text when the verb addresses no seat or the argument is not text.
 */
export function seatTextOf(verb: VerbName, parsed: unknown): string {
  const { targetArgument } = verbSpecOf(verb);
  if (targetArgument === undefined || typeof parsed !== "object" || parsed === null) {
    return "";
  }
  for (const [key, value] of Object.entries(parsed)) {
    if (key === targetArgument && typeof value === "string") {
      return value;
    }
  }
  return "";
}

/** The seat a verb's arguments name, or undefined for a verb with no seat or a seat text that is not canonical. */
export function targetOf(verb: VerbName, parsed: unknown): SeatName | undefined {
  if (!needsSeatTarget(verb)) {
    return undefined;
  }
  const seat = parseSeatName(seatTextOf(verb, parsed));
  if (seat.ok) {
    return seat.value;
  }
  return undefined;
}

/**
 * What authorization is asked about a core verb: the caller, the verb with the access the protocol's
 * table gives it, and the seat the call addresses. Access keeps no list of verbs of its own, so the
 * table is the one place who may call a verb is written.
 */
export function coreAuthorizationOf(call: {
  readonly principal: Principal;
  readonly verb: VerbName;
  readonly target: SeatName | undefined;
  readonly realm?: CallerRealm | undefined;
  readonly outputPath?: string | undefined;
  readonly partition?: string | undefined;
}): AuthorizationRequest {
  const { principal, verb, target, realm, outputPath, partition } = call;
  return {
    principal,
    verb,
    access: verbSpecOf(verb).access,
    target,
    ...(realm !== undefined && { realm }),
    ...(outputPath !== undefined && { outputPath }),
    ...(partition !== undefined && { partition }),
  };
}
