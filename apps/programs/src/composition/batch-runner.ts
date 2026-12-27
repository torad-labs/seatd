/**
 * Bounded multi-slot batch worklist runner (`seatd batch`).
 *
 * Claims admitted slots from `Batches` (`batches.sqlite.ts`) up to the batch's declared
 * concurrency, dispatches each slot as an isolated `batch:<id>:<slot>` run through
 * `runCoordinator`, and handles per-slot invalidation, withdrawal, quarantine and grading.
 */
import { type BatchRecord, summary } from "../adapters/sqlite/batch-summary.sqlite.ts";
import { Batches } from "../adapters/sqlite/batches.sqlite.ts";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { requireExecutables } from "../control/native-preflight.adapter.ts";
import { measured } from "./batch-grade.ts";
import type { Command } from "./program-router.ts";
import type { runCoordinator } from "./run-coordinator.ts";

type Slot = BatchRecord["slots"][number];
type Controller = ReturnType<typeof runCoordinator>;
const MAX_DELAY = 2_147_483_647;
function running(slot: Slot): boolean {
  return slot.state === "active" || slot.state === "withdrawing";
}

class BatchRunner {
  private readonly queue: Batches;
  private readonly journal: ReturnType<typeof reactions>;
  private readonly leases: Endpoints;
  private readonly store: WorkflowStore;
  private readonly controller: Controller;
  private readonly signal: AbortSignal;
  private readonly waiters = new Map<string, PromiseWithResolvers<unknown>>();
  private readonly busy = new Map<string, string>();
  private readonly parked = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(store: WorkflowStore, controller: Controller, signal: AbortSignal) {
    this.store = store;
    this.queue = new Batches(store);
    this.leases = new Endpoints(store);
    this.journal = reactions(store);
    this.controller = controller;
    this.signal = signal;
    signal.addEventListener("abort", () => {
      for (const wake of this.parked.values()) {
        clearTimeout(wake);
      }
      for (const waiter of this.waiters.values()) {
        waiter.reject(signal.reason);
      }
    });
    this.pump();
  }

  private pump(): void {
    if (this.signal.aborted) {
      return;
    }
    for (const group of this.queue.claim()) {
      for (const slot of group.slots) {
        if (running(slot)) {
          this.start(group, slot);
        }
      }
    }
    for (const [id, waiter] of this.waiters) {
      const group = this.queue.read(id);
      if (
        group &&
        !group.slots.some(running) &&
        (!group.slots.some((s) => s.state === "queued") || group.slots.some((s) => s.state === "quarantined"))
      ) {
        this.waiters.delete(id);
        waiter.resolve(this.view(group));
      }
    }
  }

  private start(group: BatchRecord, slot: Slot): void {
    const { run, state, subject, ticket } = slot;
    if (this.busy.get(run) === state || (state === "active" && this.parked.has(run))) {
      return;
    }
    this.busy.set(run, state);
    this.unpark(run);
    let request: Command = { action: "run", id: run, subject, plan: group.plan, ...(ticket && { ticket }) };
    if (state === "withdrawing") {
      request = { action: "cancel", id: run };
    }
    void this.perform(group, slot, request).then(
      () => {
        if (this.busy.get(run) === state) {
          this.busy.delete(run);
          this.pump();
        }
      },
      (error: unknown) => {
        if (!this.signal.aborted) {
          this.busy.delete(run);
          this.waiters.get(group.id)?.reject(error);
          this.waiters.delete(group.id);
        }
      },
    );
  }

  private unpark(run: string): void {
    clearTimeout(this.parked.get(run));
    this.parked.delete(run);
  }

  private park(run: string, deadline: number): void {
    const timer = setTimeout(
      () => {
        this.parked.delete(run);
        this.pump();
      },
      Math.min(MAX_DELAY, Math.max(0, deadline - Date.now())),
    );
    this.parked.set(run, timer);
  }

  private async perform(group: BatchRecord, slot: Slot, request: Command): Promise<void> {
    const { run, state } = slot;
    try {
      await this.controller.submit(request);
    } catch (error) {
      if (this.signal.aborted || this.busy.get(run) !== state) {
        return;
      }
      const row = this.leases.read(run);
      if (!row || state === "withdrawing" || row.cancelled) {
        throw error;
      }
      // A disputed application must remain charged even if retirement outlives this writer.
      this.queue.dispute(run);
      return;
    }
    if (this.signal.aborted || this.busy.get(run) !== state) {
      return;
    }
    this.finish(group, slot);
  }

  private finish(group: BatchRecord, { run, state, disposition: prior }: Slot): void {
    const lifetime = this.leases.read(run);
    if (lifetime && !lifetime.settled) {
      this.park(run, lifetime.started + lifetime.plan.objective.timeoutMs);
      return;
    }
    if (lifetime?.settled && (lifetime.isRetired === false || lifetime.fault !== undefined)) {
      this.queue.finish(run, { disposition: "uncertain", isQuarantined: true });
      return;
    }
    if (group.batch.completion && state === "active" && prior !== "uncertain") {
      const disposition = this.measure(run, lifetime);
      this.queue.finish(run, {
        disposition,
        isUnissued: disposition === "expired",
        isQuarantined: disposition === "uncertain",
      });
      return;
    }
    let disposition = "cancelled";
    if (lifetime?.live) {
      disposition = this.journal.read(run).cut.disposition ?? "uncertain";
    } else if (state === "active") {
      disposition = "expired";
    }
    if (prior === "uncertain") {
      disposition = "uncertain";
    }
    this.queue.finish(run, { disposition, isQuarantined: disposition === "uncertain" });
  }

  private measure(run: string, lifetime: ReturnType<Endpoints["read"]>): string {
    if (!lifetime?.settled || lifetime.fault !== undefined || lifetime.cancelled) {
      return "uncertain";
    }
    // Only an expiry before any request can enter the replacement branch.
    if (!lifetime.live) {
      return "expired";
    }
    const { cut } = this.journal.read(run);
    if (cut.disposition === "expired" && cut.cleanup === "proven" && !cut.request) {
      const { entries } = this.journal.history(run);
      if (!entries.some((entry) => entry.cut.request)) {
        return "expired";
      }
    }
    return measured(cut, lifetime.plan);
  }

  private view(group: BatchRecord): unknown {
    const { id, slots } = group;
    const events = this.queue.events(id);
    if (group.batch.completion) {
      return { id, slots, events, replacements: group.replacements, ...summary(group) };
    }
    return { id, slots, events };
  }

  private inspect(group: BatchRecord, command: Command): Promise<unknown> {
    if (command.slotId === undefined) {
      if (command.action !== "show" && command.action !== "replay") {
        throw new Error("Select the batch slot");
      }
      return Promise.resolve(this.view(group));
    }
    const slot = group.slots.find((s) => s.id === command.slotId);
    if (!slot) {
      throw new Error("Missing batch slotId");
    }
    const { run } = slot;
    if (command.observation) {
      if (slot.state !== "active" && slot.state !== "settled") {
        throw new Error("Item is not active");
      }
      this.controller.observe(run, command.observation);
      if (slot.state === "active") {
        this.unpark(run);
        this.pump();
      }
      return Promise.resolve(this.journal.cursors(run));
    }
    if (command.projection) {
      return Promise.resolve(
        this.journal.project(run, command.projection.consumer, command.projection.through),
      );
    }
    if (command.action === "cursors") {
      return Promise.resolve(this.journal.cursors(run));
    }
    return Promise.resolve(this.controller.submit({ ...command, id: run }) ?? slot);
  }

  private admit(command: Command): void {
    const { id, plan, batch } = command;
    if (!(plan && batch)) {
      throw new Error("Expected a verified program and batch");
    }
    if (
      this.store.isRemoved(id) ||
      this.store.list().some((entry) => entry.id === id) ||
      this.journal.list().includes(id) ||
      this.leases.read(id)
    ) {
      throw new Error("Batch ID already in use");
    }
    if (!this.queue.read(id)) {
      requireExecutables(plan.objective);
    }
    this.queue.admit(id, plan, batch);
  }

  private abandon(group: BatchRecord, command: Command): Promise<unknown> {
    const slot = group.slots.find((s) => s.id === command.slotId);
    if (
      slot?.state !== "quarantined" ||
      slot.run !== command.originalRun ||
      this.leases.read(slot.run)?.isRetired !== true
    ) {
      throw new Error("Expected the original quarantined run and verified endpoint retirement");
    }
    this.queue.finish(slot.run, { disposition: "uncertain", isQuarantined: false });
    this.pump();
    return Promise.resolve(this.queue.events(group.id));
  }

  submit(command: Command): Promise<unknown> | undefined {
    const { action, id } = command;
    if (action === "batch") {
      this.admit(command);
    }
    const group = this.queue.read(id);
    if (!group) {
      if (command.slotId !== undefined || action === "withdraw") {
        throw new Error("Unknown batch");
      }
      return;
    }
    if (action === "abandon") {
      return this.abandon(group, command);
    }
    if (["show", "replay", "observe", "project", "cursors"].includes(action)) {
      return this.inspect(group, command);
    }
    if (action === "withdraw" && !group.slots.some((s) => s.id === command.slotId)) {
      throw new Error("Unknown slotId");
    }
    if (action === "cancel" || action === "withdraw") {
      this.queue.cancel(id, command.slotId);
    } else if (action !== "batch" && action !== "recover" && action !== "reconcile") {
      throw new Error("Expected a batch command");
    }
    const waiter = this.waiters.get(id) ?? Promise.withResolvers<unknown>();
    this.waiters.set(id, waiter);
    this.pump();
    return waiter.promise;
  }
}

export { BatchRunner };
