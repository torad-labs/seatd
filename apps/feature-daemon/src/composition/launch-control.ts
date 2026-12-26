import type { LaunchControl } from "#server/launch-lineage.service.ts";
import type { RootBase } from "./daemon-base.ts";

export function launchControlOf(base: RootBase): LaunchControl {
  const { facts, machine } = base.host;
  return {
    bindings: base.storage.launchers,
    isScopedToken(token: string): boolean {
      const seat = base.access.identify(token);
      if (seat === undefined) {
        return false;
      }
      const row = base.storage.launchers.get(seat);
      return row?.managedSource !== undefined && row.tokenDigest === Bun.SHA256.hash(token, "hex");
    },
    facts,
    ids: base.ids,
    boot: machine.bootId() ?? null,
  };
}
