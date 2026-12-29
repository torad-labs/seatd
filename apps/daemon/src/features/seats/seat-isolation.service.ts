import type { IsolatedLaunch, IsolationQuery, IsolationSummary } from "@seatd/protocol/isolation.types";
import type { AbsolutePath } from "#kernel/absolute-path.ts";
import type { IsolationStatus } from "#kernel/isolation.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatName } from "#kernel/seat-name.ts";

import { publicStatus, summaryOf } from "./seat-isolation.policy.ts";
import type { ResourceBinding, SeatIsolation } from "./seat-isolation.port.ts";

import type {
  IsolationIdentity,
  LaunchProgram,
  Resource,
  RetirementEvidence,
} from "./seat-isolation.types.ts";
import { ended, fail, retry } from "./seat-resource-cleanup.service.ts";

import { plan, program, provision, reserve } from "./seat-resource-launch.service.ts";
import { activate, adopt, refresh } from "./seat-resource-observer.service.ts";
import { type IsolationDeps, ResourceState } from "./seat-resource-state.service.ts";

const PAGE = 64;
function matches(record: Resource, query: IsolationQuery): boolean {
  if (query.resourceId !== undefined) {
    return record.resourceId === query.resourceId;
  }
  return query.seat === undefined || query.seat === record.launchSeat || query.seat === record.currentSeat;
}

function retryAll(state: ResourceState, rows: readonly Resource[]): Promise<void> {
  return rows.reduce<Promise<void>>(
    (prior, row) => prior.then(() => retry(state, state.get(row.resourceId))),
    Promise.resolve(),
  );
}
function createIsolation(deps: IsolationDeps): SeatIsolation {
  const state = new ResourceState(deps);
  const { controllers, starting } = state;
  return {
    plan: (seat: SeatName, args: IsolatedLaunch): ReturnType<SeatIsolation["plan"]> =>
      plan(state, { seat, args }),
    reserve: (
      seat: SeatName,
      identity: IsolationIdentity,
      options: { readonly outputLog: AbsolutePath | undefined },
    ): void => reserve(state, { seat, identity, outputLog: options.outputLog }),
    outputLogOf: (id: string): AbsolutePath | undefined => state.get(id).outputLog,
    provision: (identity: IsolationIdentity): Promise<void> => provision(state, identity),
    program: (identity: IsolationIdentity, scope: ScopeName | undefined): LaunchProgram | undefined =>
      program(state, identity, scope),
    activate: (binding: ResourceBinding): void => activate(state, binding),
    adopt: (input: Parameters<SeatIsolation["adopt"]>[0]): boolean => adopt(state, input),
    awaitExit(id: string): void {
      state.live.add(id);
      state.release(id);
    },
    fail: (id: string): Promise<void> => fail(state, id),
    ended: (id: string, outcome: RetirementEvidence): void => ended(state, id, outcome),
    declared: deps.declared,
    reload: deps.profiles.reload,
    unrecognized(instance: string | undefined, terminal: number): void {
      state.noteAmbiguous(instance, terminal);
    },
    pending: (seat: SeatName): boolean => starting.has(seat),
    cancel(seat: SeatName): string | undefined {
      const id = starting.get(seat);
      if (id !== undefined) {
        controllers.get(id)?.abort();
      }
      return id;
    },
    isCancelled: (id: string): boolean => controllers.get(id)?.signal.aborted === true,
    rename(id: string, to: SeatName): void {
      state.save({ ...state.get(id), currentSeat: to });
    },
    summary: (id: string): IsolationSummary => summaryOf(state.get(id)),
    ...queries(state),
  };
}
function queries(
  state: ResourceState,
): Pick<SeatIsolation, "status" | "reconcile" | "recover" | "beginDrain" | "drain"> {
  const { ledger } = state.deps;
  const { controllers, live, cleanups, inspections } = state;
  return {
    async status(query: IsolationQuery): Promise<readonly IsolationStatus[]> {
      const rows = ledger
        .list()
        .filter((record) => matches(record, query))
        .slice(0, PAGE);
      await Promise.all(
        rows
          .filter((row) => row.mode === "openshell" && live.has(row.resourceId))
          .map((row) => refresh(state, row.resourceId)),
      );
      return rows.map((row) => publicStatus(state.get(row.resourceId)));
    },
    async reconcile(query: IsolationQuery): Promise<readonly IsolationStatus[]> {
      const rows = ledger
        .list()
        .filter(
          (row) =>
            matches(row, query) && (query.resourceId !== undefined || row.cleanupStatus !== "reclaimed"),
        );
      await retryAll(state, rows);
      return rows.slice(0, PAGE).map((row) => publicStatus(state.get(row.resourceId)));
    },
    async recover(): Promise<void> {
      await retryAll(
        state,
        ledger.list().filter((row) => row.cleanupStatus === "pending" || row.lifecycleState === "active"),
      );
    },
    beginDrain(): void {
      state.isDraining = true;
      for (const id of state.timers.keys()) {
        state.stopWatching(id);
      }
      for (const controller of controllers.values()) {
        controller.abort();
      }
    },
    async drain(): Promise<void> {
      await Promise.allSettled([...cleanups.values(), ...inspections.values()]);
    },
  };
}

export { createIsolation };
