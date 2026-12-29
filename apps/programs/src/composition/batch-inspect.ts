import type { BatchRecord } from "../adapters/sqlite/batch-summary.sqlite.ts";
import type { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import type { Command } from "./program-router.ts";
import type { Controller } from "./run-host.types.ts";

interface InspectContext {
  readonly controller: Controller;
  readonly journal: ReactionStore;
  /** The batch's own view, answered when no slot is selected. */
  view(): unknown;
  wakeSlot(run: string): void;
}

/** A read of a batch or of one of its slots: `show`, `replay`, `observe`, `project` and `cursors`. */
function inspectBatch(ctx: InspectContext, group: BatchRecord, command: Command): Promise<unknown> {
  if (command.slotId === undefined) {
    if (command.action !== "show" && command.action !== "replay") {
      throw new Error("Select the batch slot");
    }
    return Promise.resolve(ctx.view());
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
    return Promise.resolve(ctx.journal.cursors(run));
  }
  if (command.projection) {
    return Promise.resolve(ctx.journal.project(run, command.projection.consumer, command.projection.through));
  }
  if (command.action === "cursors") {
    return Promise.resolve(ctx.journal.cursors(run));
  }
  return Promise.resolve(ctx.controller.submit({ ...command, id: run }) ?? slot);
}

export { inspectBatch };
