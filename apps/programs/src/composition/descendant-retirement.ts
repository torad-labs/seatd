import type { BatchRecord } from "../adapters/sqlite/batch-summary.sqlite.ts";
import type { Batches } from "../adapters/sqlite/batches.sqlite.ts";
import type { Endpoints, Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import type { Links } from "../adapters/sqlite/links.sqlite.ts";

function isChildUnretired(childRow: Lifetime | undefined): boolean {
  if (childRow === undefined || childRow.fault !== undefined) {
    return false;
  }
  return !childRow.settled || childRow.isRetiring === true;
}

type Slot = BatchRecord["slots"][number];

/** Every child gets a fresh ID under an existing parent, so attachments and batch slots form a tree. */
function someDescendant(
  links: Links,
  batches: Batches,
  id: string,
  is: { slot(slot: Slot): boolean; run(run: string): boolean },
): boolean {
  const slots = batches.read(id)?.slots ?? [];
  const children = [...links.list(id).map((link) => link.child), ...slots.map((slot) => slot.run)];
  return (
    slots.some((slot) => is.slot(slot)) ||
    children.some((child) => is.run(child) || someDescendant(links, batches, child, is))
  );
}

function isDeferredSlotRetirement(
  links: Links,
  leases: Endpoints,
  options: { readonly run: string; readonly lifetime: Lifetime | undefined; readonly batches: Batches },
): boolean {
  const { lifetime, run, batches } = options;
  if (!lifetime?.settled || lifetime.fault !== undefined) {
    return false;
  }
  if (lifetime.isRetiring === true) {
    return true;
  }
  return someDescendant(links, batches, run, {
    slot: (slot: Slot) => slot.state === "active" || slot.state === "withdrawing",
    run: (child: string) => isChildUnretired(leases.read(child)),
  });
}

function isFailedRow(row: Lifetime | undefined): boolean {
  if (row === undefined) {
    return false;
  }
  // A run that kept its result beside a failed cleanup did not fail: its held tools keep the place charged.
  return (
    row.fault !== undefined ||
    (row.settled === true &&
      row.isRetiring !== true &&
      row.isRetired === false &&
      row.cleanupFault === undefined)
  );
}

function hasDescendantCleanupFailure(
  links: Links,
  leases: Endpoints,
  batches: Batches,
  rootId: string,
): boolean {
  return someDescendant(links, batches, rootId, {
    slot: (slot: Slot) => slot.state === "quarantined",
    run: (child: string) => isFailedRow(leases.read(child)),
  });
}

function assertDisplacedCleanup(links: Links, rows: Endpoints, batches: Batches, child: string): void {
  const row = rows.read(child);
  const isUnretired =
    row?.fault !== undefined ||
    (row?.settled === true && row.isRetired === false) ||
    isDeferredSlotRetirement(links, rows, { run: child, lifetime: row, batches }) ||
    hasDescendantCleanupFailure(links, rows, batches, child);
  if (isUnretired) {
    throw new Error(row?.fault ?? row?.cleanupFault?.reason ?? "Displaced attachment cleanup failed");
  }
}

export { assertDisplacedCleanup, hasDescendantCleanupFailure, isDeferredSlotRetirement };
