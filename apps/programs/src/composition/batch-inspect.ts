import { type BatchRecord, summary } from "../adapters/sqlite/batch-summary.sqlite.ts";
import type { Batches } from "../adapters/sqlite/batches.sqlite.ts";
import type { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import type { BatchHolds } from "./batch-held.ts";
import { waitingView } from "./batch-waiting.ts";
import type { Command } from "./program-router.ts";
import type { Controller } from "./run-host.types.ts";
import { subtreeRetirement, subtreeRetirementFields } from "./subtree-retirement.ts";

interface InspectContext {
  readonly controller: Controller;
  readonly journal: ReactionStore;
  /** The batch's own view, answered when no slot is selected. */
  view(): unknown;
  wakeSlot(run: string): void;
}

interface BatchViewContext {
  readonly store: WorkflowStore;
  readonly queue: Batches;
  readonly holds: BatchHolds;
}

function buildBatchView(ctx: BatchViewContext, group: BatchRecord): unknown {
  const { id, replacements, batch } = group;
  const waiting = waitingView(ctx.queue, group, ctx.holds.heldRuns());
  const graded = batch.completion && { replacements, ...summary(group) };
  const retirement = subtreeRetirementFields(subtreeRetirement(ctx.store, id));
  return {
    id,
    ...waiting,
    events: ctx.queue.events(id),
    ...graded,
    ...ctx.holds.view(group),
    ...retirement,
  };
}

/** A read of a batch or of one of its slots: `show`, `replay`, `observe`, `project` and `cursors`. */
function inspectBatch(ctx: InspectContext, group: BatchRecord, command: Command): unknown {
  if (command.slotId === undefined) {
    if (command.action !== "show" && command.action !== "replay") {
      throw new Error("Select the batch slot");
    }
    return ctx.view();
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
    ctx.controller.observe(run, command.observation);
    if (slot.state === "active") {
      ctx.wakeSlot(run);
    }
    return ctx.journal.cursors(run);
  }
  if (command.projection) {
    return ctx.journal.project(run, command.projection.consumer, command.projection.through);
  }
  if (command.action === "cursors") {
    return ctx.journal.cursors(run);
  }
  return ctx.controller.submit({ ...command, id: run }) ?? slot;
}

export { buildBatchView, inspectBatch };
