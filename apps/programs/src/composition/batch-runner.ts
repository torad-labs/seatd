/** Bounded multi-slot batch worklist runner (`seatd batch`). */
import { type BatchRecord, summary } from "../adapters/sqlite/batch-summary.sqlite.ts";
import { Batches } from "../adapters/sqlite/batches.sqlite.ts";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { Links } from "../adapters/sqlite/links.sqlite.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { requireExecutables } from "../control/native-preflight.adapter.ts";
import { decideBatchSlotFinish } from "./batch-grade.ts";
import { BatchHolds } from "./batch-held.ts";
import { inspectBatch } from "./batch-inspect.ts";
import { waitingView } from "./batch-waiting.ts";
import { parentLookup } from "./held-below.ts";
import type { Command } from "./program-router.ts";
import type { Controller } from "./run-host.types.ts";

type Slot = BatchRecord["slots"][number];
const MAX_DELAY = 2_147_483_647;
function running(slot: Slot): boolean {
  return slot.state === "active" || slot.state === "withdrawing";
}

class BatchRunner {
  private readonly queue: Batches;
  private readonly journal: ReactionStore;
  private readonly leases: Endpoints;
  private readonly links: Links;
  private readonly store: WorkflowStore;
  private readonly controller: Controller;
  private readonly signal: AbortSignal;
  private readonly waiters = new Map<string, PromiseWithResolvers<unknown>>();
  private readonly busy = new Map<string, string>();
  private readonly parked = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly holds: BatchHolds;
  private cancelRun: ((run: string) => Promise<unknown>) | undefined;

  constructor(
    store: WorkflowStore,
    controller: Controller,
    signal: AbortSignal,
    options?: { readonly shouldDeferPump?: boolean },
  ) {
    this.store = store;
    this.queue = new Batches(store);
    this.leases = new Endpoints(store);
    this.links = new Links(store);
    this.journal = new ReactionStore(store);
    this.controller = controller;
    this.signal = signal;
    const { queue, leases } = this;
    this.holds = new BatchHolds({
      queue,
      leases,
      signal,
      recover: controller.recoverHeld,
      parentOf: parentLookup(store),
      standsBehind: controller.standsBehind,
      pump: (): void => this.pump(),
      failed: (id: string, error: unknown): void => this.fail(id, error),
    });
    signal.addEventListener("abort", () => {
      for (const wake of this.parked.values()) {
        clearTimeout(wake);
      }
      for (const waiter of this.waiters.values()) {
        waiter.reject(signal.reason);
      }
    });
    if (options?.shouldDeferPump !== true) {
      this.pump();
    }
  }

  bindCancel(cancelRun: (run: string) => Promise<unknown>): void {
    this.cancelRun = cancelRun;
  }

  restore(): void {
    this.pump();
  }

  private pump(): void {
    if (this.signal.aborted) {
      return;
    }
    for (const group of this.queue.claim(this.holds.heldRuns())) {
      for (const slot of group.slots) {
        if (running(slot)) {
          this.start(group, slot);
        }
      }
    }
    for (const [id, waiter] of this.waiters) {
      const group = this.queue.read(id);
      if (group) {
        this.settle(group, waiter);
      }
    }
  }

  /** A waiting caller gets the error once; the next command on the batch starts afresh. */
  private fail(id: string, error: unknown): void {
    const waiter = this.waiters.get(id);
    this.waiters.delete(id);
    waiter?.reject(error);
  }

  /** Answers a batch that is finished, or that cannot go on by itself and whose next move is the caller's. */
  private settle(group: BatchRecord, waiter: PromiseWithResolvers<unknown>): void {
    if (group.slots.some((s) => s.state === "queued" || running(s))) {
      const blocked = this.holds.blocked(group.id);
      if (blocked.length === 0 || this.holds.onBlocked(group.id, blocked) === "wait") {
        return;
      }
    } else {
      this.holds.forget(group.id);
    }
    this.holds.done(group.id);
    this.waiters.delete(group.id);
    waiter.resolve(this.view(group));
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
          this.fail(group.id, error);
        }
      },
    );
  }

  private unpark(run: string): void {
    clearTimeout(this.parked.get(run));
    this.parked.delete(run);
  }

  wakeSlot(run: string): void {
    if (run.startsWith("batch:") && !this.signal.aborted) {
      this.unpark(run);
      this.pump();
    }
  }

  private park(run: string, deadline: number): void {
    this.unpark(run);
    const delay = Math.min(MAX_DELAY, Math.max(0, deadline - Date.now()));
    this.parked.set(
      run,
      setTimeout(() => {
        this.parked.delete(run);
        this.pump();
      }, delay),
    );
  }

  private async perform(group: BatchRecord, slot: Slot, request: Command): Promise<void> {
    const { run, state } = slot;
    try {
      if (state === "withdrawing" && this.cancelRun !== undefined) {
        await this.cancelRun(run);
      } else {
        await this.controller.submit(request);
      }
      if (!(this.signal.aborted || this.busy.get(run) !== state)) {
        this.finish(group, slot);
      }
    } catch (error) {
      if (this.signal.aborted || this.busy.get(run) !== state) {
        return;
      }
      const row = this.leases.read(run);
      if (!row || state === "withdrawing" || row.cancelled) {
        throw error;
      }
      this.queue.dispute(run);
    }
  }

  private finish(group: BatchRecord, staleSlot: Slot): void {
    const latestGroup = this.queue.read(group.id) ?? group;
    const current = latestGroup.slots.find((candidate) => candidate.run === staleSlot.run);
    if (!current) {
      return;
    }
    const decision = decideBatchSlotFinish(
      { journal: this.journal, leases: this.leases, links: this.links, queue: this.queue },
      latestGroup,
      current,
      staleSlot.state,
    );
    if (decision.kind === "park") {
      this.park(current.run, decision.deadline);
    } else if (decision.kind === "finish") {
      this.queue.finish(current.run, {
        disposition: decision.disposition,
        isQuarantined: decision.isQuarantined,
        ...(decision.isUnissued !== undefined && { isUnissued: decision.isUnissued }),
      });
    }
  }

  private view(group: BatchRecord): unknown {
    const { id, replacements, batch } = group;
    const waiting = waitingView(this.queue, group, this.holds.heldRuns());
    const graded = batch.completion && { replacements, ...summary(group) };
    return { id, ...waiting, events: this.queue.events(id), ...graded, ...this.holds.view(group) };
  }

  private admit({ id, plan, batch }: Command): void {
    if (!(plan && batch)) {
      throw new Error("Expected a verified program and batch");
    }
    const isTaken =
      this.store.isRemoved(id) ||
      this.store.list().some((entry) => entry.id === id) ||
      this.journal.list().includes(id) ||
      Boolean(this.leases.read(id));
    if (isTaken) {
      throw new Error("Batch ID already in use");
    }
    if (!this.queue.read(id)) {
      requireExecutables(plan.objective);
    }
    this.queue.admit(id, plan, batch);
  }

  private cancelGroup(id: string, group: BatchRecord, slotId: string | undefined): void {
    this.queue.cancel(id, slotId);
    for (const slot of group.slots) {
      this.unpark(slot.run);
    }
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
      this.holds.abandon(group, command);
      this.pump();
      return Promise.resolve(this.queue.events(group.id));
    }
    if (["show", "replay", "observe", "project", "cursors"].includes(action)) {
      const { controller, journal } = this;
      const wake = (run: string): void => this.wakeSlot(run);
      const view = (): unknown => this.view(group);
      return inspectBatch({ controller, journal, wakeSlot: wake, view }, group, command);
    }
    if (action === "withdraw" && !group.slots.some((s) => s.id === command.slotId)) {
      throw new Error("Unknown slotId");
    }
    if (action === "cancel" || action === "withdraw") {
      this.cancelGroup(id, group, command.slotId);
    } else if (!["batch", "recover", "reconcile", "take"].includes(action)) {
      throw new Error("Expected a batch command");
    }
    return this.answer(id, command.onHeld);
  }

  /** The batch's answer. A `take` frees held places now, also while slots work, and stays for later ones. */
  private answer(id: string, onHeld: Command["onHeld"]): Promise<unknown> {
    const waiter = this.waiters.get(id) ?? Promise.withResolvers<unknown>();
    this.waiters.set(id, waiter);
    this.holds.choose(id, onHeld);
    if (onHeld === "take") {
      this.holds.recover(id, true).catch((error: unknown) => this.fail(id, error));
    } else {
      this.pump();
    }
    return waiter.promise;
  }
}

export { BatchRunner };
