import { bindingModeAllows, isPathInsideWorkspace } from "#kernel/realm.policy.ts";
import type {
  BindingMode,
  RealmRefusal,
  RealmTargetGrant,
  ScopedRealm,
  TargetRelation,
} from "#kernel/realm.types.ts";
import type { AuthorizationDecision, CallAccess } from "./authorization.types.ts";

interface ScopedRealmCheck {
  readonly realm: ScopedRealm;
  readonly verb: string;
  readonly access: CallAccess;
  readonly target: string | undefined;
  readonly outputPath?: string | undefined;
  readonly partition?: string | undefined;
}

const ALLOWED: AuthorizationDecision = { kind: "allowed" };

/** A refusal whose reason says, after what was refused, how the parent realm grants it. */
function realmDenied(
  { realm, access }: ScopedRealmCheck,
  refused: Pick<RealmRefusal, "target" | "howToGrant"> & {
    readonly reason: string;
    /** What the call needed, where that is not its verb's own mode. */
    readonly requiredMode?: RealmRefusal["requiredMode"];
  },
): AuthorizationDecision {
  const { target, howToGrant, reason, requiredMode = access.mode } = refused;
  return {
    kind: "denied",
    denial: "realmDenied",
    reason: `${reason}; ${howToGrant}`,
    realmRefusal: { heldRealm: realm.realmId, requiredMode, target, howToGrant },
  };
}

function grantOf({ realm, access }: ScopedRealmCheck, target: string): string {
  return `Grant mode "${access.mode}" on "${target}" at the parent port for realm ${realm.realmId}`;
}

function isHostOnlyRelation(relations: readonly TargetRelation[]): boolean {
  return relations.length > 0 && relations.every((relation) => relation === "host");
}

function matchingGrant(
  grants: readonly RealmTargetGrant[],
  target: string,
  options: { readonly partition: string | undefined; readonly requiredMode: BindingMode },
): RealmTargetGrant | undefined {
  const matches = grants.filter(
    (grant) =>
      grant.target === target && (grant.partition === undefined || grant.partition === options.partition),
  );
  return matches.find((grant) => bindingModeAllows(grant.mode, options.requiredMode)) ?? matches[0];
}

function checkOutputPath(check: ScopedRealmCheck): AuthorizationDecision | undefined {
  const { realm, outputPath } = check;
  if (outputPath === undefined) {
    return undefined;
  }
  if (isPathInsideWorkspace(outputPath, realm.workspaceDir)) {
    return undefined;
  }
  return realmDenied(check, {
    reason: `output destination ${outputPath} is outside scoped realm ${realm.realmId}`,
    target: outputPath,
    howToGrant: `Use an output path inside the realm workspace or grant destination access at the parent port for realm ${realm.realmId}.`,
  });
}

function checkUntargeted(check: ScopedRealmCheck): AuthorizationDecision {
  const { realm, verb, access, partition } = check;
  const { mode } = access;
  if (access.callers !== "hostOnly" && mode === "observe" && access.isRealmFiltered === true) {
    return ALLOWED;
  }
  const wildcard = matchingGrant(realm.grants, "*", { partition, requiredMode: mode });
  if (wildcard !== undefined && bindingModeAllows(wildcard.mode, mode)) {
    return ALLOWED;
  }
  return realmDenied(check, {
    reason: `scoped realm ${realm.realmId} lacks "${mode}" grant for ${verb}`,
    target: verb,
    howToGrant: `${grantOf(check, "*")} to call ${verb}.`,
  });
}

function checkSelfTarget(check: ScopedRealmCheck, target: string): AuthorizationDecision {
  const { realm, verb, access, partition } = check;
  const { mode } = access;
  const targetRelations: readonly TargetRelation[] = access.targetRelations;
  if (!targetRelations.includes("self")) {
    return realmDenied(check, {
      reason: `scoped realm ${realm.realmId} cannot target self (${target}) with ${verb}`,
      target,
      howToGrant: `${grantOf(check, target)}; self-targeting is not allowed for ${verb}.`,
    });
  }
  if (mode === "observe" || mode === "shared-service") {
    return ALLOWED;
  }
  const explicit = matchingGrant(realm.grants, target, { partition, requiredMode: mode });
  if (explicit !== undefined && bindingModeAllows(explicit.mode, mode)) {
    return ALLOWED;
  }
  if (mode === "exclusive") {
    return ALLOWED;
  }
  return realmDenied(check, {
    reason: `scoped realm ${realm.realmId} lacks "${mode}" on ${target}`,
    target,
    howToGrant: `${grantOf(check, target)}.`,
  });
}

function checkChildTarget(check: ScopedRealmCheck, target: string): AuthorizationDecision {
  const { realm, verb, access, partition } = check;
  const { mode } = access;
  const targetRelations: readonly TargetRelation[] = access.targetRelations;
  if (!targetRelations.includes("owned-child")) {
    return realmDenied(check, {
      reason: `scoped realm ${realm.realmId} cannot call ${verb} on owned child ${target}`,
      target,
      howToGrant: `${grantOf(check, target)}.`,
    });
  }
  if (mode !== "admin") {
    return ALLOWED;
  }
  const explicit = matchingGrant(realm.grants, target, { partition, requiredMode: mode });
  if (explicit !== undefined && explicit.mode === "admin") {
    return ALLOWED;
  }
  return realmDenied(check, {
    reason: `scoped realm ${realm.realmId} needs explicit admin grant for ${verb} on ${target}`,
    target,
    howToGrant: `Grant explicit "admin" maintenance access on "${target}" at the parent port for realm ${realm.realmId}.`,
  });
}

function checkGrantedTarget(check: ScopedRealmCheck, target: string): AuthorizationDecision {
  const { realm, verb, access, partition } = check;
  const { mode } = access;
  const targetRelations: readonly TargetRelation[] = access.targetRelations;
  const grant = matchingGrant(realm.grants, target, { partition, requiredMode: mode });
  if (grant === undefined || !targetRelations.includes("granted")) {
    return realmDenied(check, {
      reason: `scoped realm ${realm.realmId} has no grant for ${verb} on ${target}`,
      target,
      howToGrant: `${grantOf(check, target)}.`,
    });
  }
  if (!bindingModeAllows(grant.mode, mode)) {
    return realmDenied(check, {
      reason: `scoped realm ${realm.realmId} holds "${grant.mode}" on ${target} but ${verb} requires "${mode}"`,
      target,
      howToGrant: `Upgrade grant on "${target}" from "${grant.mode}" to "${mode}" at the parent port for realm ${realm.realmId}.`,
    });
  }
  return ALLOWED;
}

/**
 * Evaluates a call from a scoped child realm against its K2 binding mode, target relation, and workspace
 * boundary. Root-Realm callers bypass this policy completely so owner shells and Desktop have zero friction.
 */
function authorizeScopedRealm(check: ScopedRealmCheck): AuthorizationDecision {
  const { realm, verb, access, target } = check;
  if (access.callers === "hostOnly" || isHostOnlyRelation(access.targetRelations)) {
    return realmDenied(check, {
      reason: `${verb} requires the owner's Root Realm, not scoped realm ${realm.realmId}`,
      requiredMode: "host",
      target: target ?? verb,
      howToGrant: `Run ${verb} from the owner's Root Realm outside scoped realm ${realm.realmId}.`,
    });
  }
  const outputRefusal = checkOutputPath(check);
  if (outputRefusal !== undefined) {
    return outputRefusal;
  }
  if (target === undefined) {
    return checkUntargeted(check);
  }
  if (target === realm.seat && !realm.explicitOnly) {
    return checkSelfTarget(check, target);
  }
  if (realm.ownedChildren.includes(target)) {
    return checkChildTarget(check, target);
  }
  return checkGrantedTarget(check, target);
}

export type { ScopedRealmCheck };
export { authorizeScopedRealm };
