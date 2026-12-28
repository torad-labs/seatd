import type { Batches } from "../adapters/sqlite/batches.sqlite.ts";
import type { Endpoints, Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import type { Links } from "../adapters/sqlite/links.sqlite.ts";

function isChildUnretired(childRow: Lifetime | undefined): boolean {
  if (childRow === undefined || childRow.fault !== undefined) {
    return false;
  }
  return !childRow.settled || childRow.isRetiring === true;
}

function enqueueDeferredBatch(batches: Batches | undefined, id: string, queue: string[]): boolean {
  const batch = batches?.read(id);
  if (batch === undefined) {
    return false;
  }
  if (batch.slots.some((slot) => slot.state === "active" || slot.state === "withdrawing")) {
    return true;
  }
  for (const slot of batch.slots) {
    queue.push(slot.run);
  }
  return false;
}

function isDeferredSlotRetirement(
  links: Links,
  leases: Endpoints,
  options: { readonly run: string; readonly lifetime: Lifetime | undefined; readonly batches?: Batches },
): boolean {
  const { lifetime, run, batches } = options;
  if (!lifetime?.settled || lifetime.fault !== undefined) {
    return false;
  }
  if (lifetime.isRetiring === true) {
    return true;
  }
  const queue = links.list(run).map((link) => link.child);
  if (enqueueDeferredBatch(batches, run, queue)) {
    return true;
  }
  const visited = new Set<string>([run]);
  while (queue.length > 0) {
    const childId = queue.shift();
    if (childId !== undefined && !visited.has(childId)) {
      visited.add(childId);
      if (isChildUnretired(leases.read(childId)) || enqueueDeferredBatch(batches, childId, queue)) {
        return true;
      }
      for (const nested of links.list(childId)) {
        queue.push(nested.child);
      }
    }
  }
  return false;
}

function enqueueFailedBatch(batches: Batches, id: string, queue: string[]): boolean {
  const batch = batches.read(id);
  if (batch === undefined) {
    return false;
  }
  if (batch.slots.some((slot) => slot.state === "quarantined")) {
    return true;
  }
  for (const slot of batch.slots) {
    queue.push(slot.run);
  }
  return false;
}

function isFailedRow(row: Lifetime | undefined): boolean {
  if (row === undefined) {
    return false;
  }
  return (
    row.fault !== undefined || (row.settled === true && row.isRetiring !== true && row.isRetired === false)
  );
}

function hasDescendantCleanupFailure(
  links: Links,
  leases: Endpoints,
  batches: Batches,
  rootId: string,
): boolean {
  const queue = links.list(rootId).map((link) => link.child);
  if (enqueueFailedBatch(batches, rootId, queue)) {
    return true;
  }
  const visited = new Set<string>([rootId]);
  while (queue.length > 0) {
    const childId = queue.shift();
    if (childId !== undefined && !visited.has(childId)) {
      visited.add(childId);
      if (isFailedRow(leases.read(childId)) || enqueueFailedBatch(batches, childId, queue)) {
        return true;
      }
      for (const nested of links.list(childId)) {
        queue.push(nested.child);
      }
    }
  }
  return false;
}

function assertDisplacedCleanup(links: Links, rows: Endpoints, batches: Batches, child: string): void {
  const row = rows.read(child);
  const isUnretired =
    row?.fault !== undefined ||
    (row?.settled === true && row.isRetired === false) ||
    isDeferredSlotRetirement(links, rows, { run: child, lifetime: row, batches }) ||
    hasDescendantCleanupFailure(links, rows, batches, child);
  if (isUnretired) {
    throw new Error(row?.fault ?? "Displaced attachment cleanup failed");
  }
}

export { assertDisplacedCleanup, hasDescendantCleanupFailure, isDeferredSlotRetirement };
