import type { IsolationState } from "@seatd/protocol/isolation.types";

import type { Clock, TimerId } from "#kernel/clock.port.ts";
import type { IdSource } from "#kernel/id-source.port.ts";
import type { Logger } from "#kernel/logger.port.ts";

import type { SeatName } from "#kernel/seat-name.ts";
import { transitionResource } from "./seat-isolation.machine.ts";

import type { OpenShell, ProfileSource, WorkspaceFiles } from "./seat-isolation.port.ts";
import type { ResourceRepository } from "./seat-isolation.repository.ts";
import type { IsolationIdentity, Resource } from "./seat-isolation.types.ts";

import type { SeatScopes } from "./seat-scopes.port.ts";

export interface IsolationDeps {
  readonly files: WorkspaceFiles;
  readonly isHolderEnabled: boolean;
  holderInstance(): string | undefined;
  readonly profiles: ProfileSource;
  readonly provider: OpenShell;
  readonly ledger: ResourceRepository;
  readonly clock: Clock;
  readonly ids: IdSource;
  readonly scopes: SeatScopes;
  readonly logger: Logger;
  readonly path?: string | undefined;
  readonly denylist?: readonly string[] | undefined;
  declared(seat: SeatName): boolean;
}

export class ResourceState {
  readonly deps: IsolationDeps;
  readonly plans = new WeakMap<IsolationIdentity, Resource>();
  readonly timers = new Map<string, TimerId>();
  readonly starting = new Map<SeatName, string>();
  readonly controllers = new Map<string, AbortController>();
  readonly live = new Set<string>();
  readonly ambiguous = new Map<string, Set<number>>();
  readonly unverified = new Set<string>();
  readonly cleanups = new Map<string, Promise<void>>();
  readonly inspections = new Map<string, Promise<void>>();
  isDraining = false;
  canLaunch(): boolean {
    return !this.isDraining;
  }
  constructor(deps: IsolationDeps) {
    this.deps = deps;
  }
  get(id: string): Resource {
    const record = this.deps.ledger.get(id);
    if (record === undefined) {
      throw new Error("unknown generation");
    }
    return record;
  }
  save(record: Resource): Resource {
    const updated = { ...record, updatedAtMs: this.deps.clock.now() };
    this.deps.ledger.update(updated);
    return updated;
  }
  move(record: Resource, to: IsolationState, options: { readonly reason?: string } = {}): Resource {
    const { reason: _reason, ...previous } = record;
    const stamp: { reclaimedAtMs?: number } = {};
    if (to === "reclaimed") {
      stamp.reclaimedAtMs = this.deps.clock.now();
    }
    return this.save({
      ...previous,
      ...options,
      lifecycleState: to,
      cleanupStatus: transitionResource(record.lifecycleState, to),
      ...stamp,
    });
  }
  noteAmbiguous(instance: string | undefined, terminal: number): void {
    if (instance !== undefined) {
      const terminals = this.ambiguous.get(instance) ?? new Set<number>();
      terminals.add(terminal);
      this.ambiguous.set(instance, terminals);
    }
  }
  stopWatching(id: string): void {
    const timer = this.timers.get(id);
    if (timer !== undefined) {
      this.deps.clock.clearTimer(timer);
      this.timers.delete(id);
    }
  }
  release(id: string): void {
    this.controllers.delete(id);
    for (const [seat, resource] of this.starting) {
      if (resource === id) {
        this.starting.delete(seat);
      }
    }
  }

  signalOf(id: string): AbortSignal {
    const controller = this.controllers.get(id);
    if (controller === undefined) {
      throw new Error("stale generation");
    }
    controller.signal.throwIfAborted();
    return controller.signal;
  }
}
