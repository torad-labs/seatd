/**
 * K2 realm authority types owned by the daemon kernel so every feature and server module shares one
 * structural contract with `@seatd/protocol/verb-spec` without importing outside `kernel/`.
 */

export type BindingMode = "observe" | "shared-service" | "partitioned" | "exclusive" | "admin";

export type TargetRelation = "self" | "owned-child" | "granted" | "host";

export interface RealmRefusal {
  readonly heldRealm: string;
  readonly requiredMode: BindingMode | "host";
  readonly target: string;
  readonly howToGrant: string;
}

export interface RealmTargetGrant {
  readonly target: string;
  readonly mode: BindingMode;
  /** Optional partition key when `mode` is `"partitioned"`. */
  readonly partition?: string;
}

export interface RealmPolicy {
  readonly workspaceDir?: string;
  readonly ownedChildren?: readonly string[];
  readonly grants?: readonly RealmTargetGrant[];
}

export interface ScopedRealm {
  readonly kind: "scoped";
  /** Managed launches have a seat identity but receive no implicit authority over that seat. */
  readonly explicitOnly?: true;
  readonly realmId: string;
  readonly seat: string;
  readonly revision: number;
  readonly workspaceDir?: string;
  readonly ownedChildren: readonly string[];
  readonly grants: readonly RealmTargetGrant[];
}

export type CallerRealm = { readonly kind: "root" } | ScopedRealm;

export const ROOT_REALM: CallerRealm = { kind: "root" };
