import type { BindingMode, CallerRealm, RealmTargetGrant, ScopedRealm } from "./realm.types.ts";

/** Whether a seat is visible to the caller's realm in `list` and `subscribeEvents` streams. */
function isSeatVisibleToRealm(
  realm: CallerRealm | undefined,
  seat: string,
  partition?: string | null,
): boolean {
  if (realm === undefined || realm.kind === "root") {
    return true;
  }
  return (
    (!realm.explicitOnly && seat === realm.seat) ||
    realm.ownedChildren.includes(seat) ||
    realm.grants.some(
      (grant) => grant.target === seat && (grant.partition === undefined || grant.partition === partition),
    )
  );
}

/**
 * Normalizes an absolute POSIX path by resolving `.` and `..` segments without touching the filesystem,
 * so destination confinement checks cannot be bypassed by traversal segments.
 */
function normalizeAbsolutePath(raw: string): string | undefined {
  if (!raw.startsWith("/")) {
    return undefined;
  }
  const parts: string[] = [];
  for (const segment of raw.split("/")) {
    if (segment === "..") {
      if (parts.length === 0) {
        return undefined;
      }
      parts.pop();
    } else if (segment !== "" && segment !== ".") {
      parts.push(segment);
    }
  }
  return `/${parts.join("/")}`;
}

/** Whether `candidate` resolves inside `workspaceDir` (or equals it). */
function isPathInsideWorkspace(candidate: string, workspaceDir: string | undefined): boolean {
  if (workspaceDir === undefined) {
    return false;
  }
  const normalizedCandidate = normalizeAbsolutePath(candidate);
  const normalizedWorkspace = normalizeAbsolutePath(workspaceDir);
  if (normalizedCandidate === undefined || normalizedWorkspace === undefined) {
    return false;
  }
  if (normalizedWorkspace === "/") {
    return normalizedCandidate.startsWith("/");
  }
  return (
    normalizedCandidate === normalizedWorkspace || normalizedCandidate.startsWith(`${normalizedWorkspace}/`)
  );
}

/**
 * Whether a held binding mode satisfies a required mode. The five modes are relationships, not a linear
 * rank: `observe` never mutates, `shared-service` never stops or reconfigures, `partitioned` stays in its
 * partition, `exclusive` controls its target without admin rights, and `admin` never overrides `hostOnly`.
 */
function bindingModeAllows(held: BindingMode, required: BindingMode): boolean {
  if (held === required || required === "observe" || held === "admin") {
    return true;
  }
  if (held === "exclusive") {
    return required === "shared-service" || required === "partitioned";
  }
  return false;
}

function intersectMode(first: BindingMode, second: BindingMode): BindingMode {
  if (first === second) {
    return first;
  }
  if (bindingModeAllows(first, second)) {
    return second;
  }
  if (bindingModeAllows(second, first)) {
    return first;
  }
  return "observe";
}

function intersectWorkspace(first: string | undefined, second: string | undefined): string | undefined {
  if (first === undefined || second === undefined) {
    return undefined;
  }
  if (isPathInsideWorkspace(first, second)) {
    return first;
  }
  if (isPathInsideWorkspace(second, first)) {
    return second;
  }
  return undefined;
}

function intersectGrants(
  first: readonly RealmTargetGrant[],
  second: readonly RealmTargetGrant[],
): readonly RealmTargetGrant[] {
  const result: RealmTargetGrant[] = [];
  for (const left of first) {
    for (const right of second) {
      if (
        right.target === left.target &&
        (left.partition === undefined || right.partition === undefined || left.partition === right.partition)
      ) {
        const mode = intersectMode(left.mode, right.mode);
        const partition = left.partition ?? right.partition;
        result.push({
          target: left.target,
          mode,
          ...(partition !== undefined && { partition }),
        });
      }
    }
  }
  return result;
}

function intersectScoped(tokenRealm: ScopedRealm, peerRealm: ScopedRealm): ScopedRealm {
  const ownedChildren = peerRealm.ownedChildren.filter((child) => tokenRealm.ownedChildren.includes(child));
  const grants = intersectGrants(tokenRealm.grants, peerRealm.grants);
  const workspaceDir = intersectWorkspace(tokenRealm.workspaceDir, peerRealm.workspaceDir);
  let seat = "";
  if (tokenRealm.seat === peerRealm.seat) {
    ({ seat } = peerRealm);
  }
  return {
    kind: "scoped",
    realmId: peerRealm.realmId,
    ...((tokenRealm.explicitOnly ?? peerRealm.explicitOnly) && { explicitOnly: true }),
    seat,
    revision: Math.max(tokenRealm.revision, peerRealm.revision),
    ...(workspaceDir !== undefined && { workspaceDir }),
    ownedChildren,
    grants,
  };
}

/**
 * Monotonic K2 authority attenuation (`tokenRealm ∩ peerRealm`): presenting a stronger bearer credential
 * (including `host.token` or another seat's token) from a scoped peer NEVER widens the peer's realm.
 */
function intersectRealms(tokenRealm: CallerRealm, peerRealm: CallerRealm): CallerRealm {
  if (tokenRealm.kind === "root" && peerRealm.kind === "root") {
    return { kind: "root" };
  }
  if (tokenRealm.kind === "root") {
    return peerRealm;
  }
  if (peerRealm.kind === "root") {
    return tokenRealm;
  }
  return intersectScoped(tokenRealm, peerRealm);
}

export {
  bindingModeAllows,
  intersectRealms,
  isPathInsideWorkspace,
  isSeatVisibleToRealm,
  normalizeAbsolutePath,
};
