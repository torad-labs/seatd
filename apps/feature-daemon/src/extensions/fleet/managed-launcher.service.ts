import type { ProcessSpec, SeatLauncher } from "#features/seats/seat-launcher.port.ts";
import type { Registration } from "./managed.port.ts";
import { save } from "./managed-observation.service.ts";
import { entering } from "./managed-restore.service.ts";
import type { ManagedDeps, TaskStore } from "./task-store.port.ts";

function failureName(error: unknown): string {
  if (error instanceof Error) {
    return error.name;
  }
  return "unknown";
}
/** Starts the launcher. One that comes back and could not even be started has used up no start. */
function startOf(
  deps: ManagedDeps,
  store: TaskStore,
  {
    record,
    scoped,
    spec,
  }: { readonly record: Registration; readonly scoped: Registration; readonly spec: ProcessSpec },
): ReturnType<ManagedDeps["io"]["start"]> {
  try {
    return deps.io.start(scoped, spec);
  } catch (error) {
    if (record.receipt.restore !== undefined) {
      save(store, record);
    }
    throw error;
  }
}
type Started = ReturnType<ManagedDeps["io"]["start"]>;
interface Pending {
  launcher?: Started | undefined;
}
function registerScoped(
  deps: ManagedDeps,
  record: Registration,
  identity: { scope: string; token: string; pid: number; start: string },
): void {
  const { seat } = record;
  const { token, scope, pid, start } = identity;
  const { io } = deps;
  const { ids } = io;
  // The supervised process is the root of this receiver's entire tree, including any adapter.
  io.launchers.put({
    seat,
    managedSource: record.source,
    ...(record.request.realmPolicy?.grants.length && {
      realmPolicy: { grants: record.request.realmPolicy.grants },
    }),
    lineage: {
      launch: ids.uuid(),
      realm: { run: ids.uuid(), id: ids.uuid(), revision: 1 },
      child: ids.uuid(),
      parent: null,
      boot: io.bootId() ?? null,
    },
    tokenDigest: io.dispatchId(token),
    secret: ids.uuid(),
    scope,
    launcherPid: pid,
    launcherStart: start,
    launcherVersion: null,
    generation: 1,
    childPid: null,
    childStart: null,
  });
}
function startLauncher(
  deps: ManagedDeps,
  store: TaskStore,
  record: Registration,
  spec: ProcessSpec,
): Started {
  const { pipes } = deps.features.seats;
  const { seat } = record;
  const { token } = spec.owner;
  if (spec.scope === undefined) {
    throw new Error("managed launch requires containment");
  }
  // The irreversible boundary. Once a scope is recorded, recovery observes it; it never spawns again.
  const scoped = save(store, entering(deps, store, { record, scope: spec.scope.scope }));
  const launcher = startOf(deps, store, { record, scoped, spec });
  const { pid, exited } = launcher;
  const life = deps.io.facts.identity(pid);
  const reported = pipes.report(seat, { token, event: { kind: "started", pid } });
  void exited.then(
    (code: number) => {
      pipes.report(seat, { token, event: { kind: "exited", exit: { code, signal: undefined } } });
    },
    (error: unknown) =>
      deps.io.logger.warn("managed launcher exit unavailable", {
        seat,
        kind: failureName(error),
      }),
  );
  try {
    if (!reported.ok) {
      throw new Error("managed registration refused");
    }
    save(store, { ...scoped, pid, ...(life.kind === "known" && { start: life.value.start }) });
    if (record.request.scoped === true) {
      if (life.kind !== "known" || launcher.admit === undefined) {
        throw new Error("scoped launcher identity unavailable");
      }
      registerScoped(deps, record, { scope: spec.scope.scope, token, pid, start: life.value.start });
    }
    return launcher;
  } catch (error) {
    launcher.abort?.();
    throw error;
  }
}
function controlledLaunch(
  deps: ManagedDeps,
  store: TaskStore,
  record: Registration,
  pending: Pending,
): SeatLauncher {
  const { pipes } = deps.features.seats;
  const launch = pipes.launch();
  return {
    spawn(spec: ProcessSpec): ReturnType<SeatLauncher["spawn"]> {
      const started = launch.external.launcher.spawn(spec);
      try {
        pending.launcher = startLauncher(deps, store, record, spec);
      } catch (error) {
        deps.io.logger.warn("managed launcher start failed", {
          seat: record.seat,
          kind: failureName(error),
        });
        pipes.report(record.seat, {
          token: spec.owner.token,
          event: { kind: "failed", reason: "managed launcher start failed" },
        });
      }
      return started;
    },
  };
}

export { controlledLaunch, failureName, type Pending };
