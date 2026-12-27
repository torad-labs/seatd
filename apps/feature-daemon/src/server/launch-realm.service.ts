import type { LauncherBinding } from "#kernel/launcher.repository.ts";
import { intersectRealms } from "#kernel/realm.policy.ts";
import { type CallerRealm, ROOT_REALM, type ScopedRealm } from "#kernel/realm.types.ts";
import { type LaunchControl, type PeerSource, scopedPeerBinding } from "./launch-lineage.service.ts";

/** Converts a scoped launcher binding into its effective K2 `ScopedRealm`. */
function realmOfBinding(binding: LauncherBinding): ScopedRealm {
  const realmRef = binding.lineage?.realm;
  let realmId = `scoped:${binding.seat}`;
  if (realmRef !== undefined) {
    realmId = `${realmRef.run}:${realmRef.id}`;
  }
  const policy = binding.realmPolicy;
  return {
    kind: "scoped",
    realmId,
    // Managed endpoints receive only explicit grants, not implicit control of their launcher.
    seat: binding.seat,
    ...(binding.managedSource !== undefined && { explicitOnly: true }),
    revision: realmRef?.revision ?? 1,
    ...(policy?.workspaceDir !== undefined && { workspaceDir: policy.workspaceDir }),
    ownedChildren: policy?.ownedChildren ?? [],
    grants: policy?.grants ?? [],
  };
}

/**
 * Whether a connecting peer or token belongs to a zero-grant scoped managed receiver (no `realmPolicy`),
 * which delegates zero daemon socket authority and is refused at token authentication.
 */
function hasZeroSocketGrant(control: LaunchControl, source: PeerSource, token: string): boolean {
  const tokenRow = control.tokenBinding?.(token);
  if (tokenRow !== undefined && tokenRow.managedSource !== undefined && tokenRow.realmPolicy === undefined) {
    return true;
  }
  if (control.isScopedToken?.(token) === true && tokenRow?.realmPolicy === undefined) {
    return true;
  }
  const peerRow = scopedPeerBinding(control, source);
  if (peerRow === "unresolved") {
    return true;
  }
  return peerRow !== undefined && peerRow.managedSource !== undefined && peerRow.realmPolicy === undefined;
}

/** Resolves the monotonic K2 realm (`tokenRealm ∩ peerRealm`) for a socket connection. */
function effectiveRealmOf(control: LaunchControl, source: PeerSource, token: string): CallerRealm {
  const tokenRow = control.tokenBinding?.(token);
  let tokenRealm: CallerRealm = ROOT_REALM;
  if (
    tokenRow !== undefined &&
    (tokenRow.realmPolicy !== undefined || tokenRow.managedSource !== undefined)
  ) {
    tokenRealm = realmOfBinding(tokenRow);
  }
  const peerRow = scopedPeerBinding(control, source);
  let peerRealm: CallerRealm = ROOT_REALM;
  if (peerRow === "unresolved") {
    peerRealm = {
      kind: "scoped",
      realmId: "scoped:unresolved",
      seat: "",
      revision: 1,
      ownedChildren: [],
      grants: [],
    };
  } else if (peerRow !== undefined) {
    peerRealm = realmOfBinding(peerRow);
  }
  return intersectRealms(tokenRealm, peerRealm);
}

export { effectiveRealmOf, hasZeroSocketGrant, realmOfBinding };
