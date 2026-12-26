/**
 * K2 realm access vocabulary shared across the protocol without circular imports.
 */

type BindingMode = "observe" | "shared-service" | "partitioned" | "exclusive" | "admin";

type TargetRelation = "self" | "owned-child" | "granted" | "host";

/** Structured refusal detail returned when a K2 realm boundary rejects an operation. */
interface RealmRefusal {
  readonly heldRealm: string;
  readonly requiredMode: BindingMode | "host";
  readonly target: string;
  readonly howToGrant: string;
}

export type { BindingMode, RealmRefusal, TargetRelation };
