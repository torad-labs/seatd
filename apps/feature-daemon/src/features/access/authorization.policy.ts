import { formatPrincipal } from "#kernel/principal.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { AuthorizationDecision, AuthorizationRequest, Denial } from "./authorization.types.ts";

/**
 * What an attach principal may do, on its own seat only. `submit` is left out on purpose, and so is
 * `attach_token_mint`, so a minted capability cannot mint more (`server/auth/PrincipalGuard.kt:28-39`).
 * `activityHistory` reads its own seat's record of activity, named as its one target seat, and `result` its own seat's
 * runs' results, as every inspection verb is read.
 */
const ATTACH_VERBS: ReadonlySet<string> = new Set<string>([
  "attach",
  "readScreen",
  "write",
  "resize",
  "watch",
  "watchResize",
  "activityHistory",
  "result",
]);

function authorizeKind(request: AuthorizationRequest, isAttachVerb: boolean): AuthorizationDecision {
  const { principal, verb, target } = request;
  switch (principal.kind) {
    case "attach":
      return authorizeAttach(principal.seat, { verb, target, isAttachVerb });
    case "host":
    case "role":
    case "seat":
      return allowed(`${formatPrincipal(principal)} principal is unrestricted`);
    default: {
      const unreachable: never = principal;
      throw new Error(`unknown principal ${JSON.stringify(unreachable)}`);
    }
  }
}

function authorizeAttach(
  seat: SeatName,
  request: { readonly verb: string; readonly target: SeatName | undefined; readonly isAttachVerb: boolean },
): AuthorizationDecision {
  const { verb, target, isAttachVerb } = request;
  if (!isAttachVerb) {
    return denied(
      "outsideAttachVerbs",
      `attach: principal is seat-scoped interactive — ${verb} is outside its verb set`,
    );
  }
  if (target !== seat) {
    return denied("attachOtherSeat", "attach: principal may only address its own seat");
  }
  return allowed(`${verb} on its own seat is the attach: principal's whole scope`);
}

function allowed(reason: string): AuthorizationDecision {
  return { kind: "allowed", reason };
}

function denied(denial: Denial, reason: string): AuthorizationDecision {
  return { kind: "denied", denial, reason };
}

/**
 * Whether a principal may call a core verb on a target. The attach principal is narrow: its own
 * verbs, on its own seat (`server/auth/PrincipalGuard.kt:179-206`). The host, every configured role
 * and every seat are unrestricted, on any seat. Until November 11, 2026 a seat was judged by the
 * verb's class and reached its own seat only; that day seatd came to refuse a seat
 * nothing (`hasHostRights` in `kernel/principal.ts`), so the class the request carries from the
 * protocol's verb table no longer decides any verdict. A verb the table does not name never reaches
 * this: the server answers it as unknown first. A reason names a role by its bare spelling and a
 * seat as `seat:<name>`.
 */
export function authorize(request: AuthorizationRequest): AuthorizationDecision {
  return authorizeKind(request, ATTACH_VERBS.has(request.verb));
}

/**
 * Whether a principal may call an extension's verb. An attach principal is refused, as it is refused
 * a core verb outside its set, and every other principal is allowed.
 */
export function authorizeExtension(request: AuthorizationRequest): AuthorizationDecision {
  return authorizeKind(request, false);
}
