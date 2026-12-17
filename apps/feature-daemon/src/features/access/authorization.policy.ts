import { formatPrincipal } from "#kernel/principal.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type {
  AuthorizationDecision,
  AuthorizationRequest,
  CallAccess,
  Denial,
} from "./authorization.types.ts";

function authorizeAttach(
  seat: SeatName,
  request: { readonly verb: string; readonly target: SeatName | undefined; readonly access: CallAccess },
): AuthorizationDecision {
  const { verb, target, access } = request;
  if (access.attach !== "ownSeat") {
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
 * Whether a principal may call a verb on a target, by the access the verb's own row gives it: the protocol's
 * verb table for a core verb, the extension that serves it for an extension's. Access keeps no list of verbs.
 * The host may call every verb. A role and a seat may call every verb whose row is open to everyone, on any
 * seat (`hasHostRights` in `kernel/principal.ts`). The attach principal is narrow: a verb its row opens to it,
 * on its own seat (`server/auth/PrincipalGuard.kt:179-206`), so a minted capability cannot mint more. A verb
 * no row names never reaches this: the server answers it as unknown first. A reason names a role by its bare
 * spelling and a seat as `seat:<name>`.
 */
export function authorize(request: AuthorizationRequest): AuthorizationDecision {
  const { principal, verb, access, target } = request;
  switch (principal.kind) {
    case "attach":
      return authorizeAttach(principal.seat, { verb, target, access });
    case "role":
    case "seat":
      if (access.callers === "hostOnly") {
        return denied("hostOnly", `${verb} is open to the local host only`);
      }
      return allowed(`${formatPrincipal(principal)} principal is unrestricted`);
    case "host":
      return allowed(`${formatPrincipal(principal)} principal is unrestricted`);
    default: {
      const unreachable: never = principal;
      throw new Error(`unknown principal ${JSON.stringify(unreachable)}`);
    }
  }
}
