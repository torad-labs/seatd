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

/** Resolve token and connector once. Managed grants belong to the admitted receiver, not its bearer. */
function effectiveRealmOf(
  control: LaunchControl,
  source: PeerSource,
  token: string,
): CallerRealm | undefined {
  const peer = scopedPeerBinding(control, source);
  if (peer === "unresolved") {
    return undefined;
  }
  const binding = control.tokenBinding?.(token);
  if (binding?.managedSource !== undefined && binding.managedSource !== peer?.managedSource) {
    return undefined;
  }
  if (
    peer?.managedSource !== undefined &&
    (peer.lineage === undefined ||
      peer.lineage.boot !== control.boot ||
      (peer.realmPolicy?.grants?.length ?? 0) === 0)
  ) {
    return undefined;
  }
  let tokenRealm: CallerRealm = ROOT_REALM;
  if (binding?.realmPolicy !== undefined) {
    tokenRealm = realmOfBinding(binding);
  }
  if (peer === undefined) {
    return tokenRealm;
  }
  return intersectRealms(tokenRealm, realmOfBinding(peer));
}

export { effectiveRealmOf };
