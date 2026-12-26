import type { Principal } from "#kernel/principal.ts";
import type { BindingMode, CallerRealm, RealmRefusal, TargetRelation } from "#kernel/realm.types.ts";
import type { SeatName } from "#kernel/seat-name.ts";

/**
 * Who may call a verb, as the verb's own row says: the protocol's verb table for a core verb, and the extension
 * that serves it for an extension's verb (17-evaluation-layer.md section 6). The domain cannot import that table,
 * so the server passes the row's access in, and the table's type must be assignable to this one. `authorize`
 * decides by a switch over each field that does not compile while a value goes unjudged.
 */
export type CallAccess =
  /** The host alone, so never an attach principal either. */
  | {
      readonly callers: "hostOnly";
      readonly attach: "never";
      readonly mode: "admin";
      readonly targetRelations: readonly ["host"];
    }
  /** A running seat alone, by its own token: the verb answers about its caller, and no other principal is a seat. */
  | {
      readonly callers: "seatOnly";
      readonly attach: "never";
      readonly mode: BindingMode;
      readonly targetRelations: readonly TargetRelation[];
      readonly isRealmFiltered?: true;
    }
  /**
   * The host, every configured role and every seat, on any seat. `ownSeat`: an attach principal may call it on
   * its own seat too. `never`: an attach principal may not call it.
   */
  | {
      readonly callers: "everyone";
      readonly attach: "ownSeat" | "never";
      readonly mode: BindingMode;
      readonly targetRelations: readonly TargetRelation[];
      readonly isRealmFiltered?: true;
    };

/** Whether a principal may call a verb on a target, by the access the verb's row gives it. */
export interface AuthorizationRequest {
  readonly principal: Principal;
  /** The verb's wire name, for the reason text. */
  readonly verb: string;
  /** Who may call the verb, from its row. */
  readonly access: CallAccess;
  /** The seat the verb addresses, or undefined for a verb without one. */
  readonly target: SeatName | undefined;
  /** Effective caller realm (`tokenRealm ∩ peerRealm`); omitted or `"root"` preserves Root-Realm behavior. */
  readonly realm?: CallerRealm | undefined;
  /** Optional output destination path (e.g. `logOutput`, `outputLog`) checked against a scoped realm's workspace. */
  readonly outputPath?: string | undefined;
  /** Optional partition key (e.g. group or workspace name) checked when a grant is `"partitioned"`. */
  readonly partition?: string | undefined;
}

/** Why a request was refused. The comment on each names the wire code the server maps it to. */
export type Denial =
  /** PRINCIPAL_DENIED: a role or a seat called a verb open to the host alone. */
  | "hostOnly"
  /** PRINCIPAL_DENIED: the host or a role called a verb that answers a seat about itself. */
  | "seatOnly"
  /** PRINCIPAL_DENIED: an attach principal called a verb outside its set. */
  | "outsideAttachVerbs"
  /** PRINCIPAL_DENIED: an attach principal addressed a seat other than its own. */
  | "attachOtherSeat"
  /** PRINCIPAL_DENIED: a scoped child realm exceeded its K2 binding mode, target relation, or workspace boundary. */
  | "realmDenied";

/** The decision, with the legacy's reason text for the wire. */
export type AuthorizationDecision =
  | { readonly kind: "allowed"; readonly reason: string }
  | {
      readonly kind: "denied";
      readonly denial: Denial;
      readonly reason: string;
      readonly realmRefusal?: RealmRefusal | undefined;
    };
