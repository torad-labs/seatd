import { isolationFiles } from "#adapters/host-files/isolation-files.adapter.ts";
import { workspaceFiles } from "#adapters/host-files/seat-workspace.adapter.ts";
import { openShell } from "#adapters/openshell/openshell.adapter.ts";
import { profileSource } from "#features/seats/isolation-config.service.ts";
import type { SeatIsolation } from "#features/seats/seat-isolation.port.ts";
import { createIsolation } from "#features/seats/seat-isolation.service.ts";
import type { SeatScopes } from "#features/seats/seat-scopes.port.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { RootBase } from "./daemon-base.ts";
import type { DaemonConfig } from "./daemon-config.ts";

export function isolationFor(parts: {
  readonly base: RootBase;
  readonly config: DaemonConfig;
  readonly scopes: SeatScopes;
}): SeatIsolation {
  const { base, config, scopes } = parts;
  const files = isolationFiles(config.isolationConfigPath ?? `${config.rootDir}/isolation.json`);
  return createIsolation({
    files: workspaceFiles(config.rootDir),
    isHolderEnabled: base.holding !== undefined,
    holderInstance: (): string | undefined => base.holding?.instance,
    ledger: base.storage.resources,
    profiles: profileSource(files, {
      logger: base.logger,
      home: config.trustSettings.homeDir,
      platform: `${base.host.platform}-${process.arch}`,
    }),
    ids: base.ids,
    clock: base.clock,
    logger: base.logger,
    scopes,
    provider: openShell(files),
    path: config.trustSettings.seatPath,
    denylist: config.seatLimits.envDenylist,
    declared: (seat: SeatName): boolean => base.storage.declarations.get(seat) !== undefined,
  });
}
