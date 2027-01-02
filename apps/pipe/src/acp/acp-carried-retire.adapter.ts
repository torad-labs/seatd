import {
  listRowIdsSync,
  retireLaunchWitnessDirSync,
  witnessDirStateSync,
} from "../adapters/host-files/launch-carry-files.adapter.ts";
import { removeLaunchWitnessDirSync } from "../adapters/host-files/launch-witness-files.adapter.ts";
import { discardFolder, keep, type Runtime } from "./acp-carried-folders.adapter.ts";
import { carriedLabelOf } from "./acp-carried-launches.policy.ts";
import { isOwnerAsWritten } from "./acp-carried-owner.policy.ts";
import { doubtOf, ownerIn, rowIn } from "./acp-carried-reads.adapter.ts";
import type { CarriedRowRecord } from "./acp-carried-records.policy.ts";
import { carryShown, loseRows } from "./acp-carried-unkept.adapter.ts";

/*
 * What becomes of a runtime folder when its connection closes (`acp-carried-takeover.adapter.ts`): it is kept by its
 * own translator while it records a row, or may, and removed only on proof that it records nothing.
 *
 * A closing connection's rows are carried first, from what the translator showed, before anything of its folder is
 * read (`carryShown`): a row whose record cannot be verified then is not a row that ended. It is lost, and its folder
 * is unproven for as long as this translator runs. The proof a removal needs is asked before the rows are counted:
 * the folder's owner record read as the one this translator wrote, its rows listed whole, and none recorded or lost.
 * A folder that fails any of that is kept under its lease with what only a running connection needs withdrawn, its
 * records left as they are, and is let go as it is when the translator exits.
 */

/** What a row of a folder this translator made itself says: what it was shown as, or the label of one never known. */
function ownWordsOf(runtime: Runtime): (rowId: string) => string {
  return (rowId: string): string => runtime.descriptions.get(rowId) ?? carriedLabelOf(rowId);
}

/** What a closed connection's folder records of the rows the connection still showed, and of any other. */
interface Recorded {
  /** The rows whose records are there and are what was recorded, and any other row the folder records. */
  readonly rows: readonly CarriedRowRecord[];
  /** The rows still shown that the folder does not record as they were shown, by intent or because it could not be read. */
  readonly lost: readonly CarriedRowRecord[];
  /** False when a record of the folder is not known, or is not what this translator recorded. */
  readonly isWhole: boolean;
}

/**
 * Holds a closed connection's folder to what the connection still showed. A row the connection knew was not recorded
 * is lost, and says nothing of the folder. A row it did record is kept only by a record that is there and is the one
 * written: any other makes the row lost and the folder's records not whole. Whatever else the folder records under a
 * row's name is kept with it.
 */
function recordedOf(
  folder: { readonly dir: string; readonly generation: string },
  held: ReturnType<typeof carryShown>,
): Recorded {
  const listed = listRowIdsSync(folder.dir);
  const rows: CarriedRowRecord[] = [];
  const lost: CarriedRowRecord[] = [];
  let isWhole = listed.isComplete;
  for (const row of held.shown.values()) {
    if (held.unkept.has(row.rowId)) {
      lost.push(row);
    } else if (doubtOf(row, rowIn(folder, row.rowId)) === undefined) {
      rows.push(row);
    } else {
      lost.push(row);
      isWhole = false;
    }
  }
  for (const rowId of listed.names.filter((name) => !held.shown.has(name))) {
    const read = rowIn(folder, rowId);
    if (read.kind === "row") {
      rows.push(read.row);
    }
    isWhole &&= read.kind !== "unknown";
  }
  return { rows, lost, isWhole };
}

/**
 * A connection closed. Its rows are carried first, from what the translator showed (`carryShown`). Its folder is then
 * removed whole only when it is proven to record nothing: made with no lease, so that it could never outlive its
 * connection; never made at all; or held under its lease, with its owner record read as the one this translator
 * wrote, whole (`acp-carried-owner.policy.ts`), its rows listed whole, and none recorded or lost. Otherwise it is kept, with what only a running connection
 * needs withdrawn. A folder whose owner record cannot be read as that one is kept by what this translator wrote of
 * it when it made it, as unproven and whatever rows it has or lacks: nothing of it is removed, and it is let go as it
 * is when the translator exits.
 */
function retireFolder(runtime: Runtime, dir: string): void {
  const held = carryShown(runtime, dir);
  const shown = [...held.shown.values()];
  if (!runtime.leases.has(dir)) {
    // Made without a lease, so nobody may take it over: it goes with its connection, and its rows are lost.
    loseRows(runtime, dir, { rows: shown, why: "unverified" });
    removeLaunchWitnessDirSync(dir);
    return;
  }
  if (witnessDirStateSync(dir) === "absent") {
    // Nothing is at the folder's name: there is nothing to keep or to prove, and its lease names nothing.
    loseRows(runtime, dir, { rows: shown, why: "unverified" });
    discardFolder(runtime, dir);
    return;
  }
  const owner = runtime.made.get(dir);
  if (owner === undefined) {
    // Nothing says what the folder is of. It is left as it is, for whoever can read it, and its lease given back.
    runtime.options.log(
      "seatd-pipe: a runtime folder's owner could not be read; the folder is left as it is",
    );
    loseRows(runtime, dir, { rows: shown, why: "unverified" });
    runtime.leases.get(dir)?.release();
    runtime.leases.delete(dir);
    return;
  }
  // Whether the folder is still the one this translator made is asked before its rows are: no count of rows, and
  // least of all a count of none, says anything of a folder whose owner record does not read as the one written,
  // in every field of it.
  const isOwnerProven = isOwnerAsWritten(ownerIn(dir, runtime.options), owner);
  const recorded = recordedOf({ dir, generation: owner.generation }, held);
  if (isOwnerProven && recorded.isWhole && recorded.rows.length === 0 && recorded.lost.length === 0) {
    discardFolder(runtime, dir);
    return;
  }
  loseRows(runtime, dir, { rows: recorded.lost, why: "unverified" });
  if (!isOwnerProven) {
    runtime.options.log(
      `seatd-pipe: a runtime folder's owner record does not read as the one written; its ${recorded.rows.length} row(s) are kept as unresolved`,
    );
  } else if (!recorded.isWhole) {
    runtime.options.log(
      `seatd-pipe: a runtime folder's rows could not all be read as they were recorded; its ${recorded.rows.length} row(s) are kept as unresolved`,
    );
  }
  retireLaunchWitnessDirSync(dir);
  keep(runtime, dir, {
    owner,
    isUnproven: !(isOwnerProven && recorded.isWhole),
    rows: recorded.rows,
    describe: ownWordsOf(runtime),
  });
}

export { retireFolder };
