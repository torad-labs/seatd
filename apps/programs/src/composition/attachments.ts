import { Batches } from "../adapters/sqlite/batches.sqlite.ts";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { type Link, type LinkCommand, Links } from "../adapters/sqlite/links.sqlite.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import type { ChildResult } from "../run/child-result.types.ts";
import type { Request } from "../run/reactions.policy.ts";
import { type claimChild, claimChildAsync, returnChild } from "./attachment-continuation.ts";
import {
  assertSettledPortReturn,
  cancellationTarget,
  continuationLinkFor,
  deadlineForLink,
  hasProvenSettledChild,
  isClosingCleanChild,
  listAttachments,
  restoreAttachments,
  settledChildOutcome,
  summary,
} from "./attachment-selection.ts";
import { cancelAttachmentSubtree, driveBatchAttachment, driveSingleAttachment } from "./batch-attachment.ts";
import { evaluateSettledBatch } from "./batch-evaluation.ts";
import type { BatchRunner } from "./batch-runner.ts";
import { assertDisplacedCleanup } from "./descendant-retirement.ts";
import type { Command } from "./program-router.ts";
import type { runCoordinator } from "./run-coordinator.ts";

const MAX_DELAY = 2_147_483_647;

class Attachments {
  private readonly root: string | undefined;
  private readonly store: WorkflowStore;
  private readonly managed: ReturnType<typeof runCoordinator>;
  private readonly groups: BatchRunner;
  private readonly batches: Batches;
  private readonly links: Links;
  private readonly journal: ReactionStore;
  private readonly rows: Endpoints;
  private readonly signal: AbortSignal;
  private readonly pending = new Map<string, Promise<void>>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    store: WorkflowStore,
    managed: ReturnType<typeof runCoordinator>,
    options: { root?: string; signal: AbortSignal; groups: BatchRunner },
  ) {
    this.root = options.root;
    this.store = store;
    this.managed = managed;
    this.groups = options.groups;
    this.batches = new Batches(store);
    this.links = new Links(store);
    this.journal = new ReactionStore(store);
    this.rows = new Endpoints(store);
    this.signal = options.signal;
    this.managed.bindAttachments(
      (request) => this.continueRun(request),
      (request) => this.cancelDisplaced(request),
    );
    this.signal.addEventListener("abort", () => {
      for (const timer of this.timers.values()) {
        clearTimeout(timer);
      }
    });
  }

  private context(): Parameters<typeof claimChild>[0] {
    const { root, rows, store, journal, links } = this;
    return { ...(root !== undefined && { root }), rows, store, journal, links };
  }

  private async continueRun(request: Request): Promise<void> {
    this.signal.throwIfAborted();
    const link = await claimChildAsync(this.context(), request, { signal: this.signal });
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

  async cancelDisplaced(request: Request): Promise<void> {
    const link = continuationLinkFor(this.links, request);
    if (link) {
      await this.fail(link, "cancelled");
      assertDisplacedCleanup(this.links, this.rows, this.batches, link.child);
    }
  }

  cancelRun(id: string): Promise<unknown> {
    return this.cancel(id);
  }

  restore(): void {
    restoreAttachments(
      { rows: this.rows, links: this.links, journal: this.journal },
      {
        cancelChild: (run: string): void => {
          void this.managed
            .submit({ id: run, action: "cancel" })
            ?.catch((error: unknown) => this.report(run, error));
        },
        failDisplaced: (link: Link): void => {
          void this.fail(link, "cancelled")
            .then(() => assertDisplacedCleanup(this.links, this.rows, this.batches, link.child))
            .catch((error: unknown) => this.report(link.id, error));
        },
        resumeLink: (link: Link): void => {
          this.schedule(link);
          if (link.state === "running" && !link.continuation) {
            void this.drive(link).catch((error: unknown) => this.report(link.id, error));
          }
        },
      },
    );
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
    const common = {
      links: this.links,
      journal: this.journal,
      signal: this.signal,
      schedule: (next: Link): void => this.schedule(next),
      fail: (next: Link): Promise<void> => this.fail(next),
      deliver: (next: Link): Promise<void> => this.deliver(next),
    };
    if (link.batch !== undefined) {
      await driveBatchAttachment({ ...common, batches: this.batches, groups: this.groups }, link);
      return;
    }
    const { root, store, rows, managed } = this;
    await driveSingleAttachment(
      { ...common, ...(root !== undefined && { root }), store, rows, managed },
      link,
    );
  }

  private async deliver(link: Link): Promise<void> {
    if (this.links.parent(link.child)?.state !== "running") {
      return;
    }
    let outcome: ChildResult | "pending";
    if (link.batch === undefined) {
      outcome = settledChildOutcome(link, this.rows, { journal: this.journal });
    } else {
      outcome = evaluateSettledBatch(link, this.batches, { rows: this.rows, journal: this.journal });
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
    // A deadline can drive a parked child after its parent's original continuation returned.
    if (link.continuation && this.managed.isActive(id)) {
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
    const { store, links, batches, rows, journal, groups, managed, signal } = this;
    const unschedule = this.unschedule.bind(this);
    return await cancelAttachmentSubtree(
      { store, links, batches, rows, journal, groups, managed, signal, unschedule },
      id,
    );
  }

  private async fail(link: Link, status: "cancelled" | "incomplete" = "incomplete"): Promise<void> {
    if (this.links.parent(link.child)?.state !== link.state) {
      return;
    }
    if (status === "incomplete" && isClosingCleanChild(link, this.rows, { journal: this.journal })) {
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
