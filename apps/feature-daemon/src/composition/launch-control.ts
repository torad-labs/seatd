import { resolveExistingAncestor } from "#adapters/host-files/output-log.adapter.ts";
import type { LauncherBinding } from "#kernel/launcher.repository.ts";
import type { LaunchControl } from "#server/launch-lineage.service.ts";
import type { RootBase } from "./daemon-base.ts";

export function launchControlOf(base: RootBase): LaunchControl {
  const { facts, machine } = base.host;
  function tokenBinding(token: string): LauncherBinding | undefined {
    const seat = base.access.identify(token);
    if (seat === undefined) {
      return undefined;
    }
    const row = base.storage.launchers.get(seat);
    if (row === undefined || row.tokenDigest !== Bun.SHA256.hash(token, "hex")) {
      return undefined;
    }
    return row;
  }
  return {
    bindings: base.storage.launchers,
    tokenBinding,
    isScopedToken(token: string): boolean {
      const row = tokenBinding(token);
      return row?.managedSource !== undefined && row.realmPolicy === undefined;
    },
    resolvePath: resolveExistingAncestor,
    facts,
    ids: base.ids,
    boot: machine.bootId() ?? null,
  };
}
