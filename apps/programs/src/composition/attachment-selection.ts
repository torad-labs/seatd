import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { wakeAt } from "../adapters/sqlite/link-escrow.sqlite.ts";
import type { Link, LinkCommand, Links } from "../adapters/sqlite/links.sqlite.ts";
import type { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { childResult } from "../run/child-result.policy.ts";
import type { ChildResult } from "../run/child-result.types.ts";
import type { Cut } from "../run/reactions.types.ts";
import type { Command } from "./program-router.ts";

const OPERATIONS = new Set(["attach", "prepare", "ready", "barrier", "activate", "trigger", "links"]);

function linkCommand(payload: JsonObject): LinkCommand | undefined {
  const { action, id } = payload;
  if (
    typeof action !== "string" ||
    !(OPERATIONS.has(action) || (action === "cancel" && payload.port !== undefined))
  ) {
    return;
  }
  if (typeof id !== "string") {
    throw new Error("Missing parent identity");
  }
  const { port, trigger, revision, epoch, child } = payload;
  return JSON.parse(JSON.stringify({ id, action, port, trigger, revision, epoch, child }));
}

function summary(
  link: Link,
): Pick<Link, "id" | "child" | "trigger" | "epoch" | "state" | "port" | "digest" | "result"> {
  const { id, child, trigger, epoch, state, port, digest } = link;
  return { id, child, trigger, epoch, state, port, digest, ...(link.result && { result: link.result }) };
}

function listAttachments(links: Links, rows: Endpoints, id: string): unknown[] {
  return links.list(id).map((entry) => {
    const description = summary(entry);
    if (entry.state === "returned" && entry.plan.endpoint?.confinement) {
      return { ...description, artifact: rows.broker.artifact(entry.child) };
    }
    return description;
  });
}

function cancellationTarget(links: Links, command: LinkCommand, actor: string): Link {
  const { id, port } = command;
  const selected = links.list(id).find((entry) => entry.port === port && entry.trigger === command.trigger);
  if (!selected || selected.epoch !== command.epoch || (actor !== "host" && actor !== selected.owner)) {
    throw new Error("Missing or stale child cancellation authority");
  }
  return selected;
}

function isClosingCleanChild(
  link: Link,
  rows: Endpoints,
  options: { readonly journal: ReactionStore },
): boolean {
  const row = rows.read(link.child);
  if (
    row === undefined ||
    row.settled === true ||
    row.fault !== undefined ||
    row.cancelled === true ||
    row.live === undefined ||
    options.journal.read(link.child).cut.phase !== "closed"
  ) {
    return false;
  }
  return Date.now() < options.journal.read(link.id).cut.deadline;
}

function deadlineForLink(link: Link, rows: Endpoints, options: { readonly journal: ReactionStore }): number {
  if (isClosingCleanChild(link, rows, options)) {
    return options.journal.read(link.id).cut.deadline;
  }
  return wakeAt(link.deadline, rows.read(link.child));
}

function hasProvenSettledChild(rows: Endpoints, child: string, status: "cancelled" | "incomplete"): boolean {
  if (status !== "incomplete") {
    return false;
  }
  const stopped = rows.read(child);
  return stopped?.settled === true && stopped.fault === undefined && stopped.cancelled !== true;
}

function isReadyChildLink(link: Link, parent: Cut, hasStarted: boolean): boolean {
  const { plan, deadline } = link;
  const now = Date.now();
  let canReturn = parent.phase === "waiting";
  if (link.continuation) {
    canReturn = parent.phase === "sent" && parent.request?.operation === link.trigger;
  }
  const hasBudget = hasStarted || now + plan.objective.timeoutMs <= deadline;
  return canReturn && now < deadline && hasBudget;
}

function assertSettledPortReturn(
  command: Command,
  rows: Endpoints,
  options: { readonly journal: ReactionStore },
): boolean {
  const { id } = command;
  const row = rows.read(id);
  if (!row?.plan.objective.extension) {
    return false;
  }
  const fact = command.observation;
  if (
    fact &&
    row.plan.objective.extension.ports.some((port) => port.id === fact.id) &&
    !options.journal.read(id).cut.frontier?.mailbox.some((entry) => entry.fact.id === fact.id)
  ) {
    throw new Error("Only a settled attachment may return to an extension port");
  }
  return command.action === "cancel";
}

function settledChildOutcome(
  link: Link,
  rows: Endpoints,
  options: { readonly journal: ReactionStore },
): ChildResult | "pending" {
  const row = rows.read(link.child);
  if (!row?.settled) {
    return "pending";
  }
  if (!row.live || row.fault !== undefined) {
    return { status: "incomplete" };
  }
  if (row.cancelled) {
    return { status: "cancelled" };
  }
  const { cut } = options.journal.read(link.child);
  // Past the deadline an unfinished cleanup is no result. A failed one is: the child kept what it closed with.
  const isCleanupOver = cut.cleanup === "proven" || row.cleanupFault !== undefined;
  if (Date.now() >= link.deadline && !isCleanupOver && row.isRetiring !== true) {
    return { status: "incomplete" };
  }
  return childResult(cut);
}

function isDisplacedContinuation(link: Link, options: { readonly journal: ReactionStore }): boolean {
  if (!link.continuation || link.state !== "running") {
    return false;
  }
  const parentCut = options.journal.read(link.id).cut;
  return parentCut.phase !== "sent" || parentCut.request?.operation !== link.trigger;
}

function continuationLinkFor(
  links: Links,
  request: {
    readonly run: string;
    readonly operation: string;
    readonly attachment?: { readonly port: string };
  },
): Link | undefined {
  const port = request.attachment?.port;
  if (port === undefined) {
    return;
  }
  const slot = `continuation:${Bun.SHA256.hash(JSON.stringify([port, request.operation]), "hex")}`;
  const link = links.read(request.run, slot);
  if (!link || ["returned", "failed", "cancelled"].includes(link.state)) {
    return;
  }
  return link;
}

function restoreAttachments(
  ctx: {
    readonly rows: Endpoints;
    readonly links: Links;
    readonly journal: ReactionStore;
  },
  callbacks: {
    cancelChild(run: string): void;
    failDisplaced(link: Link): void;
    resumeLink(link: Link): void;
  },
): void {
  for (const row of ctx.rows.pending()) {
    if (row.run.startsWith("child:") && row.cancelled) {
      callbacks.cancelChild(row.run);
    }
  }
  for (const link of ctx.links.pending()) {
    if (isDisplacedContinuation(link, { journal: ctx.journal })) {
      callbacks.failDisplaced(link);
    } else {
      callbacks.resumeLink(link);
    }
  }
}

const MAX_LINK_DELAY = 2_147_483_647;

function scheduleLinkDeadline(
  ctx: {
    readonly links: Links;
    readonly rows: Endpoints;
    readonly journal: ReactionStore;
    readonly timers: Map<string, ReturnType<typeof setTimeout>>;
  },
  link: Link,
  handlers: {
    fail(current: Link): Promise<void>;
    report(run: string, error: unknown): void;
  },
): void {
  const { child } = link;
  clearTimeout(ctx.timers.get(child));
  ctx.timers.delete(child);
  const deadline = deadlineForLink(link, ctx.rows, { journal: ctx.journal });
  const timer = setTimeout(
    () => {
      ctx.timers.delete(child);
      const current = ctx.links.parent(child);
      if (!current || ["returned", "cancelled", "failed"].includes(current.state)) {
        return;
      }
      if (Date.now() < deadlineForLink(current, ctx.rows, { journal: ctx.journal })) {
        scheduleLinkDeadline(ctx, current, handlers);
        return;
      }
      void handlers.fail(current).catch((error: unknown) => handlers.report(current.id, error));
    },
    Math.min(MAX_LINK_DELAY, Math.max(0, deadline - Date.now())),
  );
  ctx.timers.set(child, timer);
}

export {
  assertSettledPortReturn,
  cancellationTarget,
  continuationLinkFor,
  deadlineForLink,
  hasProvenSettledChild,
  isClosingCleanChild,
  isDisplacedContinuation,
  isReadyChildLink,
  linkCommand,
  listAttachments,
  restoreAttachments,
  scheduleLinkDeadline,
  settledChildOutcome,
  summary,
};
