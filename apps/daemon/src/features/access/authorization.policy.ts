import { formatPrincipal, type Principal } from "#kernel/principal.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type {
  AuthorizationDecision,
  AuthorizationRequest,
  CallAccess,
  Denial,
} from "./authorization.types.ts";
import { authorizeScopedRealm } from "./realm-authority.policy.ts";

function outsideAttachVerbs(verb: string): AuthorizationDecision {
  return denied(
    "outsideAttachVerbs",
    `attach: principal is seat-scoped interactive — ${verb} is outside its verb set`,
  );
}

function authorizeAttachOpen(
  seat: SeatName,
  request: {
    readonly verb: string;
    readonly target: SeatName | undefined;
    readonly attach: "ownSeat" | "never";
  },
): AuthorizationDecision {
  const { verb, target, attach } = request;
  switch (attach) {
    case "never":
      return outsideAttachVerbs(verb);
    case "ownSeat":
      if (target !== seat) {
        return denied("attachOtherSeat", "attach: principal may only address its own seat");
      }
      return allowed(`${verb} on its own seat is the attach: principal's whole scope`);
    default: {
      const unjudged: never = attach;
      throw new Error(`unjudged attach access ${JSON.stringify(unjudged)}`);
    }
  }
}

function authorizeAttach(
  seat: SeatName,
  request: { readonly verb: string; readonly target: SeatName | undefined; readonly access: CallAccess },
): AuthorizationDecision {
  const { verb, target, access } = request;
  switch (access.callers) {
    case "hostOnly":
    case "seatOnly":
      return outsideAttachVerbs(verb);
    case "everyone":
      return authorizeAttachOpen(seat, { verb, target, attach: access.attach });
    default: {
      const unjudged: never = access;
      throw new Error(`unjudged callers access ${JSON.stringify(unjudged)}`);
    }
  }
}

function authorizeHostRights(
  principal: Exclude<Principal, { readonly kind: "attach" }>,
  request: { readonly verb: string; readonly access: CallAccess },
): AuthorizationDecision {
  const { verb, access } = request;
  const unrestricted = allowed(`${formatPrincipal(principal)} principal is unrestricted`);
  switch (access.callers) {
    case "hostOnly":
      if (principal.kind === "host") {
        return unrestricted;
      }
      return denied("hostOnly", `${verb} is open to the local host only`);
    case "seatOnly":
      if (principal.kind === "seat") {
        return allowed(`${verb} answers ${formatPrincipal(principal)} about itself`);
      }
      return denied("seatOnly", `${verb} is open to a running seat only`);
    case "everyone":
      return unrestricted;
    default: {
      const unjudged: never = access;
      throw new Error(`unjudged callers access ${JSON.stringify(unjudged)}`);
    }
  }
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
 * The host may call every verb but one that answers a seat about itself. A role and a seat may call every verb whose
 * row is open to everyone, on any seat (`hasHostRights` in `kernel/principal.ts`). The attach principal is narrow: a verb its row opens to it,
 * on its own seat (`server/auth/PrincipalGuard.kt:179-206`), so a minted capability cannot mint more. A verb
 * no row names never reaches this: the server answers it as unknown first. A reason names a role by its bare
 * spelling and a seat as `seat:<name>`.
 */
export function authorize(request: AuthorizationRequest): AuthorizationDecision {
  const { principal, verb, access, target, realm, outputPath, partition } = request;
  let base: AuthorizationDecision;
  switch (principal.kind) {
    case "attach":
      base = authorizeAttach(principal.seat, { verb, target, access });
      break;
    case "host":
    case "role":
    case "seat":
      base = authorizeHostRights(principal, { verb, access });
      break;
    default: {
      const unreachable: never = principal;
      throw new Error(`unknown principal ${JSON.stringify(unreachable)}`);
    }
  }
  if (realm?.kind === "scoped" && principal.kind !== "attach" && access.callers === "hostOnly") {
    return authorizeScopedRealm({ realm, verb, access, target, outputPath, partition });
  }
  if (base.kind === "denied") {
    return base;
  }
  if (realm?.kind === "scoped") {
    return authorizeScopedRealm({ realm, verb, access, target, outputPath, partition });
  }
  return base;
}
