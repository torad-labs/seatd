import { Batches } from "../adapters/sqlite/batches.sqlite.ts";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { type Link, type LinkCommand, Links } from "../adapters/sqlite/links.sqlite.ts";
import { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import type { ChildResult } from "../run/child-result.types.ts";
import type { Request } from "../run/reactions.policy.ts";
import { claimChild, returnChild } from "./attachment-continuation.ts";
import {
  assertSettledPortReturn,
  cancellationTarget,
  deadlineForLink,
  hasProvenSettledChild,
  listAttachments,
  settledChildOutcome,
  summary,
} from "./attachment-selection.ts";
import { cancelAttachmentSubtree, driveBatchAttachment, evaluateSettledBatch } from "./batch-attachment.ts";
import type { BatchRunner } from "./batch-runner.ts";
import type { Command } from "./program-router.ts";
import type { runCoordinator } from "./run-coordinator.ts";

const MAX_DELAY = 2_147_483_647;

class Attachments {
  private readonly store: WorkflowStore;
  private readonly managed: ReturnType<typeof runCoordinator>;
  private readonly groups: BatchRunner | undefined;
  private readonly batches: Batches;
  private readonly links: Links;
  private readonly journal: ReturnType<typeof reactions>;
  private readonly rows: Endpoints;
  private readonly signal: AbortSignal;
  private readonly pending = new Map<string, Promise<void>>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    store: WorkflowStore,
    managed: ReturnType<typeof runCoordinator>,
    options: { signal: AbortSignal; failed(error: unknown): void; groups?: BatchRunner },
  ) {
    this.store = store;
    this.managed = managed;
    this.groups = options.groups;
    this.batches = new Batches(store);
    this.links = new Links(store);
    this.journal = reactions(store);
    this.rows = new Endpoints(store);
    this.signal = options.signal;
    managed.bindAttachments((request) => this.continueRun(request));
    this.signal.addEventListener("abort", () => {
      for (const timer of this.timers.values()) {
        clearTimeout(timer);
      }
    });
  }

  private context(): Parameters<typeof claimChild>[0] {
    return { rows: this.rows, store: this.store, journal: this.journal, links: this.links };
  }

  private async continueRun(request: Request): Promise<void> {
    this.signal.throwIfAborted();
    const link = claimChild(this.context(), request);
    if (link) {
      await this.drive(link);
    }
  }

  private report(run: string, error: unknown): void {
    if (!this.signal.aborted) {
      const row = this.rows.read(run);
      if (row && !row.settled) {
        this.rows.save({ ...row, fault: String(error) });
      }
    }
  }

  restore(): void {
    for (const row of this.rows.pending()) {
      if (row.run.startsWith("child:") && row.cancelled) {
        void this.managed
          .submit({ id: row.run, action: "cancel" })
          ?.catch((error: unknown) => this.report(row.run, error));
      }
    }
    for (const link of this.links.pending()) {
      this.schedule(link);
      if (link.state === "running" && !link.continuation) {
        void this.drive(link).catch((error: unknown) => this.report(link.id, error));
      }
    }
  }

  private schedule(link: Link): void {
    const { child } = link;
    this.unschedule(child);
    const deadline = deadlineForLink(link, this.rows, { journal: this.journal });
    const timer = setTimeout(
      () => {
        this.timers.delete(child);
        const current = this.links.parent(child);
        if (!current || ["returned", "cancelled", "failed"].includes(current.state)) {
          return;
        }
        if (Date.now() < deadlineForLink(current, this.rows, { journal: this.journal })) {
          this.schedule(current);
          return;
        }
        void this.fail(current).catch((error: unknown) => this.report(current.id, error));
      },
      Math.min(MAX_DELAY, Math.max(0, deadline - Date.now())),
    );
    this.timers.set(child, timer);
  }

  async submit(command: LinkCommand, actor: string): Promise<unknown> {
    const { action, id, port } = command;
    if (action === "links" && actor === "host") {
      return listAttachments(this.links, this.rows, id);
    }
    if (action === "cancel") {
      const selected = cancellationTarget(this.links, command, actor);
      if (!(selected.result || ["returned", "failed", "cancelled"].includes(selected.state))) {
        await this.fail(selected, "cancelled");
      }
      return summary(this.links.parent(selected.child) ?? selected);
    }
    const link = this.links.apply(command, actor);
    if (link.state === "running" && action === "trigger") {
      await this.drive(link);
    } else if (link.state !== "returned" && link.state !== "cancelled" && link.state !== "failed") {
      this.schedule(link);
    }
    this.signal.throwIfAborted();
    return summary(this.links.read(id, port) ?? link);
  }

  guard(command: Command): Promise<unknown> | undefined {
    if (assertSettledPortReturn(command, this.rows, { journal: this.journal })) {
      return this.cancel(command.id);
    }
  }

  wakeChild(child: string): void {
    if (this.signal.aborted || this.pending.has(child)) {
      return;
    }
    const link = this.links.parent(child);
    if (link?.state === "running") {
      void this.drive(link).catch((error: unknown) => this.report(link.id, error));
    }
  }

  onChildChanged(child: string): void {
    if (this.signal.aborted || this.pending.has(child) || !this.rows.read(child)?.settled) {
      return;
    }
    const link = this.links.parent(child);
    if (link?.state === "running") {
      void this.deliver(link).catch((error: unknown) => this.report(link.id, error));
    }
  }

  private drive(link: Link): Promise<void> {
    const { child } = link;
    const prior = this.pending.get(child);
    if (prior !== undefined) {
      return prior;
    }
    const work = this.start(link).finally(() => this.pending.delete(child));
    this.pending.set(child, work);
    return work;
  }

  private async start(link: Link): Promise<void> {
    if (link.batch !== undefined) {
      await driveBatchAttachment(
        {
          links: this.links,
          batches: this.batches,
          journal: this.journal,
          groups: this.groups,
          signal: this.signal,
          schedule: (batchLink: Link): void => this.schedule(batchLink),
          fail: (batchLink: Link): Promise<void> => this.fail(batchLink),
          deliver: (batchLink: Link): Promise<void> => this.deliver(batchLink),
        },
        link,
      );
      return;
    }
    const { child, id, plan, deadline } = link;
    if (this.links.parent(child)?.state !== "running") {
      return;
    }
    const { cut } = this.journal.read(id);
    const admission = this.journal.admission(id);
    const now = Date.now();
    let canReturn = cut.phase === "waiting";
    if (link.continuation) {
      canReturn = cut.phase === "sent" && cut.request?.operation === link.trigger;
    }
    if (
      !canReturn ||
      now >= deadline ||
      (!this.rows.read(child) && now + plan.objective.timeoutMs > deadline)
    ) {
      return this.fail(link);
    }
    try {
      const result = this.managed.submit({ id: child, action: "run", plan, subject: admission.input });
      this.schedule(link);
      await result;
    } catch (error) {
      this.signal.throwIfAborted();
      if (!(error instanceof Error)) {
        throw error;
      }
      const row = this.rows.read(child);
      if (row?.live && this.journal.read(child).cut.phase === "sent" && Date.now() < deadline) {
        this.schedule(link);
        return;
      }
      return this.fail(link);
    }
    this.signal.throwIfAborted();
    await this.deliver(link);
  }

  private async deliver(link: Link): Promise<void> {
    if (this.links.parent(link.child)?.state !== "running") {
      return;
    }
    let outcome: ChildResult | "pending";
    if (link.batch === undefined) {
      outcome = settledChildOutcome(link, this.rows, { journal: this.journal });
    } else {
      outcome = evaluateSettledBatch(link, this.batches);
    }
    if (outcome === "pending") {
      this.schedule(link);
      return;
    }
    await this.finish(link, outcome);
  }

  private async finish(link: Link, result: ChildResult): Promise<void> {
    this.unschedule(link.child);
    if (!returnChild(this.context(), link, result)) {
      return;
    }
    const { id } = link;
    if (link.continuation && this.pending.has(link.child)) {
      return;
    }
    await this.managed.submit({ action: "recover", id });
    this.signal.throwIfAborted();
    const upstream = this.links.parent(id);
    if (upstream) {
      await this.deliver(upstream);
    }
  }

  private unschedule(child: string): void {
    clearTimeout(this.timers.get(child));
    this.timers.delete(child);
  }

  private async cancel(id: string): Promise<unknown> {
    return await cancelAttachmentSubtree(
      {
        store: this.store,
        links: this.links,
        batches: this.batches,
        rows: this.rows,
        journal: this.journal,
        groups: this.groups,
        managed: this.managed,
        signal: this.signal,
        unschedule: (child: string): void => this.unschedule(child),
      },
      id,
    );
  }

  private async fail(link: Link, status: "cancelled" | "incomplete" = "incomplete"): Promise<void> {
    if (this.links.parent(link.child)?.state !== link.state) {
      return;
    }
    if (status === "incomplete" && Date.now() < deadlineForLink(link, this.rows, { journal: this.journal })) {
      this.schedule(link);
      return;
    }
    await this.cancel(link.child);
    if (hasProvenSettledChild(this.rows, link.child, status)) {
      return this.deliver(link);
    }
    if (this.rows.read(link.child)?.fault !== undefined) {
      return this.finish(link, { status: "incomplete" });
    }
    await this.finish(link, { status });
  }
}

export { Attachments };
