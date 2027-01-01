import { Batches } from "../adapters/sqlite/batches.sqlite.ts";
import { Endpoints, type Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import { Links } from "../adapters/sqlite/links.sqlite.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { SpawnedLoopStore } from "../adapters/sqlite/spawned-loops.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { heldBelow } from "./held-below.ts";

const TERMINAL_LINK_STATES = new Set(["returned", "cancelled", "failed"]);
const UNRETIRED_SLOT_STATES = new Set(["queued", "active", "withdrawing", "quarantined"]);

interface UnretiredNode {
  readonly id: string;
  readonly kind: "run" | "link" | "batch-slot" | "loop";
  readonly reason: string;
}

interface SubtreeRetirement {
  readonly isSubtreeRetired: boolean;
  readonly unretired: readonly UnretiredNode[];
}

interface WalkStores {
  readonly store: WorkflowStore;
  readonly rows: Endpoints;
  readonly journal: ReactionStore;
  readonly links: Links;
  readonly batches: Batches;
  readonly loops: SpawnedLoopStore;
}

interface WalkState {
  readonly visited: Set<string>;
  readonly unretired: UnretiredNode[];
}

function hasReactionRun(store: WorkflowStore, id: string): boolean {
  return store.db.query("SELECT 1 FROM reaction_runs WHERE run = ?").get(id) !== null;
}

function checkReactionPhase(stores: WalkStores, id: string, unretired: UnretiredNode[]): void {
  const { cut } = stores.journal.read(id);
  if (cut.phase !== "closed") {
    unretired.push({ id, kind: "run", reason: `phase:${cut.phase}` });
  } else if (cut.cleanup === "pending") {
    unretired.push({ id, kind: "run", reason: "cleanup-pending" });
  }
}

function checkEndpointRow(stores: WalkStores, row: Lifetime, unretired: UnretiredNode[]): void {
  const { run: id } = row;
  if (!row.settled) {
    unretired.push({ id, kind: "run", reason: "unsettled" });
  } else if (row.isRetiring === true) {
    unretired.push({ id, kind: "run", reason: "retiring" });
  } else if (row.isRetired !== true) {
    unretired.push({ id, kind: "run", reason: "not-retired" });
  } else if (row.cleanupFault !== undefined && row.cleanupFault.recoveredAt === undefined) {
    unretired.push({ id, kind: "run", reason: "cleanup-fault" });
  } else if (row.live !== undefined && hasReactionRun(stores.store, id)) {
    checkReactionPhase(stores, id, unretired);
  }
}

function checkRunNode(
  stores: WalkStores,
  id: string,
  options: { readonly isRoot: boolean; readonly unretired: UnretiredNode[] },
): void {
  const { unretired } = options;
  const row = stores.rows.read(id);
  if (row !== undefined) {
    checkEndpointRow(stores, row, unretired);
    return;
  }
  if (hasReactionRun(stores.store, id)) {
    checkReactionPhase(stores, id, unretired);
    return;
  }
  if (options.isRoot && stores.batches.read(id) === undefined) {
    unretired.push({ id, kind: "run", reason: "unknown" });
  }
}

function allBatchRuns(store: WorkflowStore, batchId: string): readonly string[] {
  return store.db
    .query<{ run: string }, [string]>("SELECT run FROM batch_items WHERE client = ?")
    .all(batchId)
    .map((entry) => entry.run);
}

function walkBatch(stores: WalkStores, id: string, state: WalkState): void {
  const batch = stores.batches.read(id);
  if (batch === undefined) {
    return;
  }
  for (const slot of batch.slots) {
    if (UNRETIRED_SLOT_STATES.has(slot.state)) {
      state.unretired.push({ id: slot.run, kind: "batch-slot", reason: `slot:${slot.state}` });
    }
    walkNode(stores, slot.run, { isRoot: false, ...state });
  }
  for (const replacement of batch.replacements ?? []) {
    walkNode(stores, replacement.run, { isRoot: false, ...state });
    walkNode(stores, replacement.supersedes, { isRoot: false, ...state });
  }
  for (const run of allBatchRuns(stores.store, id)) {
    walkNode(stores, run, { isRoot: false, ...state });
  }
}

function walkNode(stores: WalkStores, id: string, options: { readonly isRoot: boolean } & WalkState): void {
  const { visited, unretired } = options;
  if (visited.has(id)) {
    return;
  }
  visited.add(id);
  checkRunNode(stores, id, { isRoot: options.isRoot, unretired });
  for (const link of stores.links.list(id)) {
    if (!TERMINAL_LINK_STATES.has(link.state)) {
      unretired.push({ id: link.child, kind: "link", reason: `link:${link.state}` });
    }
    walkNode(stores, link.child, { isRoot: false, visited, unretired });
  }
  walkBatch(stores, id, { visited, unretired });
  for (const loop of stores.loops.childrenOf([id])) {
    if (loop.state === "running") {
      unretired.push({ id: loop.child, kind: "loop", reason: "loop:running" });
    }
    walkNode(stores, loop.child, { isRoot: false, visited, unretired });
  }
}

/** Reads subtree retirement inside an existing transaction snapshot. */
function readSubtreeRetirement(store: WorkflowStore, rootId: string): SubtreeRetirement {
  const stores: WalkStores = {
    store,
    rows: new Endpoints(store),
    journal: new ReactionStore(store),
    links: new Links(store),
    batches: new Batches(store),
    loops: new SpawnedLoopStore(store),
  };
  const unretired: UnretiredNode[] = [];
  walkNode(stores, rootId, { isRoot: true, visited: new Set(), unretired });
  const seenRunIds = new Set(unretired.filter((node) => node.kind === "run").map((node) => node.id));
  for (const held of heldBelow({ store, rows: stores.rows }, rootId)) {
    if (!seenRunIds.has(held.run)) {
      unretired.push({ id: held.run, kind: "run", reason: "cleanup-fault" });
    }
  }
  return { isSubtreeRetired: unretired.length === 0, unretired };
}

/**
 * Computes whether `rootId` and every reachable descendant (attachments, batches, slots,
 * superseded replacements, spawned loops, and held cleanup faults) is proven closed and retired.
 */
function subtreeRetirement(store: WorkflowStore, rootId: string): SubtreeRetirement {
  return store.db.transaction(() => readSubtreeRetirement(store, rootId))();
}

function subtreeRetirementFields(retirement: SubtreeRetirement): {
  readonly isSubtreeRetired: boolean;
  readonly unretired?: readonly UnretiredNode[];
} {
  return {
    isSubtreeRetired: retirement.isSubtreeRetired,
    ...(retirement.unretired.length > 0 && { unretired: retirement.unretired }),
  };
}

export type { SubtreeRetirement, UnretiredNode };
export { readSubtreeRetirement, subtreeRetirement, subtreeRetirementFields };
