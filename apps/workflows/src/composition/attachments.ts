import type { JsonObject } from "@seatd/protocol/json-value.types";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { wakeAt } from "../adapters/sqlite/link-escrow.sqlite.ts";
import { type Link, type LinkCommand, Links } from "../adapters/sqlite/links.sqlite.ts";
import { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { childResult } from "../run/child-result.policy.ts";
import type { ChildResult } from "../run/child-result.types.ts";
import type { Request } from "../run/reactions.policy.ts";
import { claimChild, returnChild } from "./attachment-continuation.ts";
import type { endpoints } from "./endpoints.ts";
import type { Command } from "./programs.ts";

const OPERATIONS = new Set(["attach", "prepare", "ready", "barrier", "activate", "trigger", "links"]);
const MAX_DELAY = 2_147_483_647;

function linkCommand(payload: JsonObject): LinkCommand | undefined {
  const { action, id } = payload;
  if (typeof action !== "string" || !(OPERATIONS.has(action) || (action === "cancel" && payload.port !== undefined))) {
    return;
  }
  if (typeof id !== "string") {
    throw new Error("Missing parent identity");
  }
  const { port, trigger, revision, epoch, child } = payload;
  return JSON.parse(JSON.stringify({ id, action, port, trigger, revision, epoch, child }));
}

function summary(link: Link): Pick<Link, "id" | "child" | "trigger" | "epoch" | "state" | "port" | "digest" | "result"> {
  const { id, child, trigger, epoch, state, port, digest } = link;
  return { id, child, trigger, epoch, state, port, digest, ...(link.result && { result: link.result }) };
}

class Attachments {
  private readonly store: WorkflowStore;
  private readonly managed: ReturnType<typeof endpoints>;
  private readonly links: Links;
  private readonly journal: ReturnType<typeof reactions>;
  private readonly rows: Endpoints;
  private readonly signal: AbortSignal;
  private readonly pending = new Map<string, Promise<void>>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly failed: (error: unknown) => void;

  constructor(
    store: WorkflowStore,
    managed: ReturnType<typeof endpoints>,
    options: { signal: AbortSignal; failed(error: unknown): void },
  ) {
    this.store = store;
    this.managed = managed;
    this.links = new Links(store);
    this.journal = reactions(store);
    this.rows = new Endpoints(store);
    this.signal = options.signal;
    this.failed = options.failed;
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

  private report(error: unknown): void {
    if (!this.signal.aborted) {
      this.failed(error);
    }
  }

  restore(): void {
    for (const row of this.rows.pending()) {
      if (row.run.startsWith("child:") && row.cancelled) {
        void this.managed
          .submit({ id: row.run, action: "cancel" })
          ?.catch((error: unknown) => this.report(error));
      }
    }
    for (const link of this.links.pending()) {
      this.schedule(link);
      if (link.state === "running" && !link.continuation) {
        void this.drive(link).catch((error: unknown) => this.report(error));
      }
    }
  }

  private schedule(link: Link): void {
    const { child } = link;
    this.unschedule(child);
    const row = this.rows.read(child);
    const deadline = wakeAt(link.deadline, row);
    const timer = setTimeout(
      () => {
        this.timers.delete(child);
        const current = this.links.parent(child);
        if (!current || ["returned", "cancelled", "failed"].includes(current.state)) {
          return;
        }
        if (Date.now() < deadline) {
          this.schedule(current);
          return;
        }
        void this.fail(current).catch((error: unknown) => this.report(error));
      },
      Math.min(MAX_DELAY, Math.max(0, deadline - Date.now())),
    );
    this.timers.set(child, timer);
  }

  async submit(command: LinkCommand, actor: string): Promise<unknown> {
    const { action, id, port } = command;
    if (action === "links" && actor === "host") {
      return this.links.list(id).map((entry) => {
        const description = summary(entry);
        if (entry.state === "returned" && entry.plan.endpoint?.confinement) {
          return { ...description, artifact: this.rows.broker.artifact(entry.child) };
        }
        return description;
      });
    }
    if (action === "cancel") {
      const selected = this.links.list(id).find((entry) => entry.port === port && entry.trigger === command.trigger);
      if (!selected || selected.epoch !== command.epoch || (actor !== "host" && actor !== selected.owner)) {
        throw new Error("Missing or stale child cancellation authority");
      }
      if (!selected.result && !["returned", "failed", "cancelled"].includes(selected.state)) {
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
    const { id, action } = command;
    const row = this.rows.read(id);
    if (!row?.plan.objective.extension) {
      return;
    }
    if (command.observation) {
      throw new Error("Only a settled attachment may return to an extension port");
    }
    if (action === "cancel") {
      return this.cancel(id);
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
    const { child, id, plan, deadline } = link;
    if (this.links.parent(child)?.state !== "running") {
      return;
    }
    const { cut } = this.journal.read(id);
    const { admission } = this.journal.history(id);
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
        // A claim may already have applied. The original trigger can only look it up.
        this.schedule(link);
        return;
      }
      return this.fail(link);
    }
    this.signal.throwIfAborted();
    await this.deliver(link);
  }

  private async deliver(link: Link): Promise<void> {
    const { child, deadline } = link;
    const current = this.links.parent(child);
    if (current?.state !== "running") {
      return;
    }
    const row = this.rows.read(child);
    if (!row?.settled) {
      this.schedule(link);
      return;
    }
    if (!row.live || row.fault !== undefined || Date.now() >= deadline) {
      return this.finish(link, { status: "incomplete" });
    }
    if (row.cancelled) {
      return this.finish(link, { status: "cancelled" });
    }
    await this.finish(link, childResult(this.journal.read(child).cut));
  }

  private async finish(link: Link, result: ChildResult): Promise<void> {
    this.unschedule(link.child);
    if (!returnChild(this.context(), link, result)) {
      return;
    }
    const { id } = link;
    if (link.continuation && this.pending.has(link.child)) {
      // The awaiting driver advances its own cut. Re-entering it here would
      // await the parent from inside the very child it is waiting for.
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

  private freeze(id: string, stops: string[]): void {
    for (const link of this.links.list(id)) {
      this.unschedule(link.child);
      this.freeze(link.child, stops);
    }
    this.links.cancel(id);
    const row = this.rows.read(id);
    if (row && !row.settled) {
      this.rows.cancel(row, this.journal);
      stops.push(id);
    }
  }

  private async cancel(id: string): Promise<unknown> {
    const stops: string[] = [];
    this.store.db
      .transaction(() => {
        this.freeze(id, stops);
      })
      .immediate();
    // Freeze the tree atomically above, then release children before their providers.
    const errors: unknown[] = [];
    await stops.reduce(async (prior, run) => {
      await prior;
      try {
        await this.managed.submit({ id: run, action: "cancel" });
      } catch (error) {
        errors.push(error);
      }
    }, Promise.resolve());
    if (errors.length > 0) {
      throw new AggregateError(errors, "Attachment cleanup failed");
    }
    this.signal.throwIfAborted();
    return this.managed.submit({ action: "show", id });
  }

  private async fail(link: Link, status: "cancelled" | "incomplete" = "incomplete"): Promise<void> {
    if (this.links.parent(link.child)?.state !== link.state) {
      return;
    }
    // Only a direct parent cancellation freezes siblings. This branch owns its subtree.
    await this.cancel(link.child);
    await this.finish(link, { status });
  }
}

export { Attachments, linkCommand };
