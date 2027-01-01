import { Batches } from "../adapters/sqlite/batches.sqlite.ts";
import type { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { Links } from "../adapters/sqlite/links.sqlite.ts";
import { SpawnedLoopStore } from "../adapters/sqlite/spawned-loops.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import type { CleanupFault } from "../run/lifetime.types.ts";

/** A run under another whose tools were never confirmed stopped, and what its failed cleanup recorded. */
interface HeldBelow {
  readonly run: string;
  readonly cleanupFault: CleanupFault;
}

/** What `run` was started by: the parent of its attachment, the run that spawned it, or the batch it is a slot of. */
type ParentOf = (run: string) => string | undefined;

function parentLookup(store: WorkflowStore): ParentOf {
  const links = new Links(store);
  const loops = new SpawnedLoopStore(store);
  const batches = new Batches(store);
  return (run: string): string | undefined =>
    links.parent(run)?.id ?? loops.read(run)?.parent ?? batches.clientOf(run);
}

/** Walk from the given run (inclusive) without following a cycle in the store. */
function findAncestor(parentOf: ParentOf, run: string, matches: (id: string) => boolean): string | undefined {
  const seen = new Set<string>();
  let current: string | undefined = run;
  while (current !== undefined && !seen.has(current)) {
    if (matches(current)) {
      return current;
    }
    seen.add(current);
    current = parentOf(current);
  }
}

/**
 * The settled runs under `id` whose failed cleanup still holds something. Their parent got their
 * result, so only this says that a tool of theirs may still run.
 */
function heldBelow(
  ctx: { readonly store: WorkflowStore; readonly rows: Endpoints },
  id: string,
): HeldBelow[] {
  const held = ctx.rows.held().flatMap((row): HeldBelow[] => {
    if (row.run === id || row.cleanupFault === undefined || row.cleanupFault.recoveredAt !== undefined) {
      return [];
    }
    return [{ run: row.run, cleanupFault: row.cleanupFault }];
  });
  if (held.length === 0) {
    return [];
  }
  const parentOf = parentLookup(ctx.store);
  return held.filter(({ run }) => findAncestor(parentOf, run, (ancestor) => ancestor === id) !== undefined);
}

/** Descendant runs and attached child batches reachable under a root run (batches in post-order). */
interface SubtreeMembers {
  readonly runs: readonly string[];
  readonly attachedBatches: readonly string[];
}

interface SubtreeStores {
  readonly store: WorkflowStore;
  readonly links: Links;
  readonly batches: Batches;
  readonly loops: SpawnedLoopStore;
}

interface SubtreeWalkState {
  readonly visited: Set<string>;
  readonly runs: string[];
  readonly attachedBatches: string[];
}

function collectBatchChildren(stores: SubtreeStores, id: string, state: SubtreeWalkState): void {
  const batch = stores.batches.read(id);
  if (batch === undefined) {
    return;
  }
  const slotRuns = new Set<string>(batch.slots.map((slot) => slot.run));
  for (const replacement of batch.replacements ?? []) {
    slotRuns.add(replacement.run);
    slotRuns.add(replacement.supersedes);
  }
  const stored = stores.store.db
    .query<{ run: string }, [string]>("SELECT run FROM batch_items WHERE client = ?")
    .all(id);
  for (const entry of stored) {
    slotRuns.add(entry.run);
  }
  for (const run of slotRuns) {
    walkSubtree(stores, run, state);
  }
  if (id.startsWith("child:")) {
    state.attachedBatches.push(id);
  }
}

function walkSubtree(stores: SubtreeStores, id: string, state: SubtreeWalkState): void {
  if (state.visited.has(id)) {
    return;
  }
  state.visited.add(id);
  state.runs.push(id);
  for (const link of stores.links.list(id)) {
    walkSubtree(stores, link.child, state);
  }
  collectBatchChildren(stores, id, state);
  for (const loop of stores.loops.childrenOf([id])) {
    walkSubtree(stores, loop.child, state);
  }
}

function collectSubtree(store: WorkflowStore, rootId: string): SubtreeMembers {
  const stores: SubtreeStores = {
    store,
    links: new Links(store),
    batches: new Batches(store),
    loops: new SpawnedLoopStore(store),
  };
  const state: SubtreeWalkState = { visited: new Set(), runs: [], attachedBatches: [] };
  walkSubtree(stores, rootId, state);
  return { runs: state.runs, attachedBatches: state.attachedBatches };
}

export type { ParentOf, SubtreeMembers };
export { collectSubtree, findAncestor, heldBelow, parentLookup };
