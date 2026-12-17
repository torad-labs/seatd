import type { Principal } from "#kernel/principal.ts";
import type { SeatName } from "#kernel/seat-name.ts";

/**
 * Who may call a verb, as the verb's own row says: the protocol's verb table for a core verb, and the extension
 * that serves it for an extension's verb (17-evaluation-layer.md section 6). The domain cannot import that table,
 * so the server passes the row's access in, and the table's type must be assignable to this one: a value the
 * table adds that authorization does not judge does not compile.
 */
export interface CallAccess {
  /** `everyone`: the host, every configured role and every seat, on any seat. `hostOnly`: the host alone. */
  readonly callers: "everyone" | "hostOnly";
  /** `ownSeat`: an attach principal may call it on its own seat. `never`: an attach principal may not call it. */
  readonly attach: "ownSeat" | "never";
}

/** Whether a principal may call a verb on a target, by the access the verb's row gives it. */
export interface AuthorizationRequest {
  readonly principal: Principal;
  /** The verb's wire name, for the reason text. */
  readonly verb: string;
  /** Who may call the verb, from its row. */
  readonly access: CallAccess;
  /** The seat the verb addresses, or undefined for a verb without one. */
  readonly target: SeatName | undefined;
}

/** Why a request was refused. The comment on each names the wire code the server maps it to. */
export type Denial =
  /** PRINCIPAL_DENIED: a role or a seat called a verb open to the host alone. */
  | "hostOnly"
  /** PRINCIPAL_DENIED: an attach principal called a verb outside its set. */
  | "outsideAttachVerbs"
  /** PRINCIPAL_DENIED: an attach principal addressed a seat other than its own. */
  | "attachOtherSeat";

/** The decision, with the legacy's reason text for the wire. */
export type AuthorizationDecision =
  | { readonly kind: "allowed"; readonly reason: string }
  | { readonly kind: "denied"; readonly denial: Denial; readonly reason: string };
