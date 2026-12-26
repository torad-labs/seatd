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

function realmDenied(reason: string, realmRefusal: RealmRefusal): AuthorizationDecision {
  return { kind: "denied", denial: "realmDenied", reason, realmRefusal };
}

function isHostOnlyRelation(relations: readonly TargetRelation[]): boolean {
  return relations.length > 0 && relations.every((relation) => relation === "host");
}

function matchingGrant(
  grants: readonly RealmTargetGrant[],
  target: string,
  options: { readonly partition: string | undefined; readonly requiredMode: BindingMode },
): RealmTargetGrant | undefined {
  return grants.find((grant) => {
    if (grant.target !== target) {
      return false;
    }
    if (grant.mode === "partitioned" && grant.partition !== undefined) {
      if (options.requiredMode === "partitioned") {
        return options.partition === grant.partition;
      }
      if (options.partition !== undefined && options.partition !== grant.partition) {
        return false;
      }
    }
    return true;
  });
}

function checkOutputPath(check: ScopedRealmCheck): AuthorizationDecision | undefined {
  const { realm, outputPath, access } = check;
  if (outputPath === undefined) {
    return undefined;
  }
  if (isPathInsideWorkspace(outputPath, realm.workspaceDir)) {
    return undefined;
  }
  const refusal: RealmRefusal = {
    heldRealm: realm.realmId,
    requiredMode: access.mode,
    target: outputPath,
    howToGrant: `Use an output path inside the realm workspace or grant destination access at the parent port for realm ${realm.realmId}.`,
  };
  return realmDenied(
    `output destination ${outputPath} is outside scoped realm ${realm.realmId}; ${refusal.howToGrant}`,
    refusal,
  );
}

function checkUntargeted(check: ScopedRealmCheck): AuthorizationDecision {
  const { realm, verb, access, partition } = check;
  const { mode } = access;
  if (access.callers !== "hostOnly" && mode === "observe" && access.isRealmFiltered === true) {
    return {
      kind: "allowed",
      reason: `scoped realm ${realm.realmId} may observe realm-filtered ${verb}`,
    };
  }
  const wildcard = matchingGrant(realm.grants, "*", { partition, requiredMode: mode });
  if (wildcard !== undefined && bindingModeAllows(wildcard.mode, mode)) {
    return {
      kind: "allowed",
      reason: `scoped realm ${realm.realmId} holds ${wildcard.mode} grant for ${verb}`,
    };
  }
  const refusal: RealmRefusal = {
    heldRealm: realm.realmId,
    requiredMode: mode,
    target: verb,
    howToGrant: `Grant mode "${mode}" on "*" at the parent port for realm ${realm.realmId} to call ${verb}.`,
  };
  return realmDenied(
    `scoped realm ${realm.realmId} lacks "${mode}" grant for ${verb}; ${refusal.howToGrant}`,
    refusal,
  );
}

function checkSelfTarget(check: ScopedRealmCheck, target: string): AuthorizationDecision {
  const { realm, verb, access, partition } = check;
  const { mode } = access;
  const targetRelations: readonly TargetRelation[] = access.targetRelations;
  if (!targetRelations.includes("self")) {
    const refusal: RealmRefusal = {
      heldRealm: realm.realmId,
      requiredMode: mode,
      target,
      howToGrant: `Grant mode "${mode}" on "${target}" at the parent port for realm ${realm.realmId}; self-targeting is not allowed for ${verb}.`,
    };
    return realmDenied(
      `scoped realm ${realm.realmId} cannot target self (${target}) with ${verb}; ${refusal.howToGrant}`,
      refusal,
    );
  }
  if (mode === "observe" || mode === "shared-service") {
    return { kind: "allowed", reason: `scoped realm ${realm.realmId} may ${mode} self (${target})` };
  }
  const explicit = matchingGrant(realm.grants, target, { partition, requiredMode: mode });
  if (explicit !== undefined && bindingModeAllows(explicit.mode, mode)) {
    return {
      kind: "allowed",
      reason: `scoped realm ${realm.realmId} holds ${explicit.mode} on self (${target})`,
    };
  }
  if (mode === "exclusive") {
    return { kind: "allowed", reason: `scoped realm ${realm.realmId} controls self (${target})` };
  }
  const refusal: RealmRefusal = {
    heldRealm: realm.realmId,
    requiredMode: mode,
    target,
    howToGrant: `Grant mode "${mode}" on "${target}" at the parent port for realm ${realm.realmId}.`,
  };
  return realmDenied(
    `scoped realm ${realm.realmId} lacks "${mode}" on ${target}; ${refusal.howToGrant}`,
    refusal,
  );
}

function checkChildTarget(check: ScopedRealmCheck, target: string): AuthorizationDecision {
  const { realm, verb, access, partition } = check;
  const { mode } = access;
  const targetRelations: readonly TargetRelation[] = access.targetRelations;
  if (!targetRelations.includes("owned-child")) {
    const refusal: RealmRefusal = {
      heldRealm: realm.realmId,
      requiredMode: mode,
      target,
      howToGrant: `Grant mode "${mode}" on "${target}" at the parent port for realm ${realm.realmId}.`,
    };
    return realmDenied(
      `scoped realm ${realm.realmId} cannot call ${verb} on owned child ${target}; ${refusal.howToGrant}`,
      refusal,
    );
  }
  if (mode !== "admin") {
    return { kind: "allowed", reason: `scoped realm ${realm.realmId} owns child ${target}` };
  }
  const explicit = matchingGrant(realm.grants, target, { partition, requiredMode: mode });
  if (explicit !== undefined && explicit.mode === "admin") {
    return { kind: "allowed", reason: `scoped realm ${realm.realmId} holds admin grant on ${target}` };
  }
  const refusal: RealmRefusal = {
    heldRealm: realm.realmId,
    requiredMode: "admin",
    target,
    howToGrant: `Grant explicit "admin" maintenance access on "${target}" at the parent port for realm ${realm.realmId}.`,
  };
  return realmDenied(
    `scoped realm ${realm.realmId} needs explicit admin grant for ${verb} on ${target}; ${refusal.howToGrant}`,
    refusal,
  );
}

function checkGrantedTarget(check: ScopedRealmCheck, target: string): AuthorizationDecision {
  const { realm, verb, access, partition } = check;
  const { mode } = access;
  const targetRelations: readonly TargetRelation[] = access.targetRelations;
  const grant = matchingGrant(realm.grants, target, { partition, requiredMode: mode });
  if (grant === undefined || !targetRelations.includes("granted")) {
    const refusal: RealmRefusal = {
      heldRealm: realm.realmId,
      requiredMode: mode,
      target,
      howToGrant: `Grant mode "${mode}" on "${target}" at the parent port for realm ${realm.realmId}.`,
    };
    return realmDenied(
      `scoped realm ${realm.realmId} has no grant for ${verb} on ${target}; ${refusal.howToGrant}`,
      refusal,
    );
  }
  if (
    grant.mode === "partitioned" &&
    grant.partition !== undefined &&
    partition === undefined &&
    mode === "partitioned"
  ) {
    const refusal: RealmRefusal = {
      heldRealm: realm.realmId,
      requiredMode: "partitioned",
      target,
      howToGrant: `Specify partition "${grant.partition}" or widen the grant on "${target}" at the parent port for realm ${realm.realmId}.`,
    };
    return realmDenied(
      `scoped realm ${realm.realmId} must stay within partition ${grant.partition} on ${target}; ${refusal.howToGrant}`,
      refusal,
    );
  }
  if (!bindingModeAllows(grant.mode, mode)) {
    const refusal: RealmRefusal = {
      heldRealm: realm.realmId,
      requiredMode: mode,
      target,
      howToGrant: `Upgrade grant on "${target}" from "${grant.mode}" to "${mode}" at the parent port for realm ${realm.realmId}.`,
    };
    return realmDenied(
      `scoped realm ${realm.realmId} holds "${grant.mode}" on ${target} but ${verb} requires "${mode}"; ${refusal.howToGrant}`,
      refusal,
    );
  }
  return {
    kind: "allowed",
    reason: `scoped realm ${realm.realmId} holds "${grant.mode}" grant on ${target}`,
  };
}

/**
 * Evaluates a call from a scoped child realm against its K2 binding mode, target relation, and workspace
 * boundary. Root-Realm callers bypass this policy completely so owner shells and Desktop have zero friction.
 */
function authorizeScopedRealm(check: ScopedRealmCheck): AuthorizationDecision {
  const { realm, verb, access, target } = check;
  if (access.callers === "hostOnly" || isHostOnlyRelation(access.targetRelations)) {
    const refusal: RealmRefusal = {
      heldRealm: realm.realmId,
      requiredMode: "host",
      target: target ?? verb,
      howToGrant: `Run ${verb} from the owner's Root Realm outside scoped realm ${realm.realmId}.`,
    };
    return realmDenied(
      `${verb} requires the owner's Root Realm, not scoped realm ${realm.realmId}; ${refusal.howToGrant}`,
      refusal,
    );
  }
  const outputRefusal = checkOutputPath(check);
  if (outputRefusal !== undefined) {
    return outputRefusal;
  }
  if (target === undefined) {
    return checkUntargeted(check);
  }
  if (target === realm.seat) {
    return checkSelfTarget(check, target);
  }
  if (realm.ownedChildren.includes(target)) {
    return checkChildTarget(check, target);
  }
  return checkGrantedTarget(check, target);
}

export type { ScopedRealmCheck };
export { authorizeScopedRealm };
