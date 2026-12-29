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

export type { ParentOf };
export { findAncestor, heldBelow, parentLookup };
