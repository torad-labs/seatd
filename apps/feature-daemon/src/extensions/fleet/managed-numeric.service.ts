import type { ManagedDeps } from "./task-store.port.ts";

interface Inherited {
  readonly boot: string | undefined;
  readonly scopedBoots: readonly (string | null | undefined)[];
  readonly hasOpenScoped: boolean;
}

/** An earlier boot is the only proof that a saved receiver cannot have survived a downgrade. */
export function permitsNumeric(support: ManagedDeps["peerSupport"], inherited: Inherited): boolean {
  const { boot, scopedBoots, hasOpenScoped } = inherited;
  return (
    support === "legacy" &&
    !hasOpenScoped &&
    scopedBoots.every(
      (prior) => boot !== undefined && prior !== null && prior !== undefined && prior !== boot,
    )
  );
}

/** No scoped launch can start in legacy mode. Check both journals for work inherited on restart. */
export function allowsNumericControl(deps: ManagedDeps): boolean {
  return permitsNumeric(deps.peerSupport, {
    boot: deps.io.bootId(),
    scopedBoots: deps.io.launchers.scoped().map((row) => row.lineage?.boot),
    hasOpenScoped:
      deps
        .store(false)
        ?.openLaunches()
        .some((row) => row.request.scoped === true) === true,
  });
}
