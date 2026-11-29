import type { Principal } from "#kernel/principal.ts";
import type { SeatName } from "#kernel/seat-name.ts";

/**
 * The class the protocol's verb table gives each verb (`server/VerbRegistry.kt:15-30`). Until
 * November 11, 2026 it was how a verb was authorized for a seat principal, and each class's comment
 * says what a seat was held to then. Since that day a seat has the host's rights, so no class
 * decides a verdict: the host, a role and a seat are unrestricted, and an attach principal has its
 * own verb set. The class still comes with every request, from the verb table or from the extension
 * that serves the verb. The domain cannot import that table, and the server passes the table's class
 * in, so a class the table adds that is not one of these does not compile.
 */
export type VerbClass =
  /** Was: a seat on itself or on no target. */
  | "ordinary"
  /** Was: a seat on itself only. */
  | "selfOnly"
  /** Was: host and roles only. */
  | "reserved"
  /** Any principal on any seat: `alive`. */
  | "anyPrincipalAnyTarget"
  /** Was: any principal, about itself: `whoami`. */
  | "anyPrincipalSelf";

/**
 * Whether a principal may call a verb on a target. The verb's class comes with the request: the
 * server reads a core verb's class from the protocol's verb table, and an extension's from the
 * extension that serves it (17-evaluation-layer.md section 6).
 */
export interface AuthorizationRequest {
  readonly principal: Principal;
  /** The verb's wire name, for the reason text and the attach principal's verb set. */
  readonly verb: string;
  /** Carried from the verb table. No verdict depends on it since a seat has the host's rights. */
  readonly verbClass: VerbClass;
  /** The seat the verb addresses, or undefined for a verb without one. */
  readonly target: SeatName | undefined;
}

/** Why a request was refused. The comment on each names the wire code the server maps it to. */
export type Denial =
  /** PRINCIPAL_DENIED: an attach principal called a verb outside its set. */
  | "outsideAttachVerbs"
  /** PRINCIPAL_DENIED: an attach principal addressed a seat other than its own. */
  | "attachOtherSeat";

/** The decision, with the legacy's reason text for the wire. */
export type AuthorizationDecision =
  | { readonly kind: "allowed"; readonly reason: string }
  | { readonly kind: "denied"; readonly denial: Denial; readonly reason: string };
