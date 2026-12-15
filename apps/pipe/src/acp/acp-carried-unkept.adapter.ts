import { removeRowSync, writeRowSync } from "../adapters/host-files/launch-carry-files.adapter.ts";
import type { Runtime } from "./acp-carried-folders.adapter.ts";
import { carriedLabelOf } from "./acp-carried-launches.policy.ts";
import { type CarriedRowRecord, isRecordableRow, isRowId, rowTextOf } from "./acp-carried-records.policy.ts";
import { describeError } from "./acp-error.policy.ts";

/*
 * The rows of a live connection as its folder records them (`acp-connection-witnesses.adapter.ts`), and the ones it
 * does not record.
 *
 * A row is recoverable only by its record: a later connection, or a later translator, knows a command that outlived
 * its connection by what the folder says of its row and nothing else. A row is not recorded when its folder is not
 * held under a lease, when what it is known by are no names a record takes, or when the write failed. Such a row is
 * not dropped: it is held here while its connection is open, and when the connection closes with the row still shown
 * it is lost. A lost row stays listed and says that its state is not known; nothing is looked up, watched, stopped or
 * removed through it (`acp-carried-held.adapter.ts`), for as long as this translator runs. No later translator is
 * told of it: there is nothing written for one to read.
 *
 * What a folder recorded of a row before a write of it failed is not what the row is now, so it is removed where it
 * can be: an earlier record must never stand for a later state that could not be written.
 */

/** Writes the row's record in the folder; why it could not be written, or nothing when it was. */
function writeFailureOf(dir: string, row: CarriedRowRecord): string | undefined {
  try {
    writeRowSync(dir, row.rowId, rowTextOf(row));
    return undefined;
  } catch (error: unknown) {
    return describeError(error);
  }
}

/**
 * Why the row is not recorded in the folder now; nothing when it is. A folder held under its lease is then left with
 * no earlier record of the row either, where that can be removed.
 */
function unrecordedReasonOf(runtime: Runtime, dir: string, row: CarriedRowRecord): string | undefined {
  if (!runtime.leases.has(dir)) {
    return "its connection's folder is not held";
  }
  let why: string | undefined = "it is known by no name a record takes";
  if (isRecordableRow(row)) {
    why = writeFailureOf(dir, row);
  }
  if (why !== undefined && isRowId(row.rowId)) {
    try {
      removeRowSync(dir, row.rowId);
    } catch (error: unknown) {
      runtime.options.log(
        `seatd-pipe: a row's earlier record could not be removed when it was no longer recorded (${describeError(error)})`,
      );
    }
  }
  return why;
}

/**
 * Desktop is shown a row of the open connection whose folder is `dir`, or what is known of its launch changed: the
 * row is recorded in the folder, or held here as one the folder does not record. Said once for each such row.
 */
function noteRow(
  runtime: Runtime,
  dir: string,
  row: CarriedRowRecord & { readonly description: string },
): void {
  runtime.descriptions.set(row.rowId, row.description);
  const unkept = runtime.unkept.get(dir) ?? new Map<string, CarriedRowRecord>();
  runtime.unkept.set(dir, unkept);
  const why = unrecordedReasonOf(runtime, dir, row);
  if (why === undefined) {
    unkept.delete(row.rowId);
    return;
  }
  if (!unkept.has(row.rowId)) {
    runtime.options.log(
      `seatd-pipe: a row is not recorded (${why}); its state will not be known once its connection closes`,
    );
  }
  unkept.set(row.rowId, row);
}

/** The row was told its end on its own connection: nothing of it is kept. */
function noteRowEnded(runtime: Runtime, dir: string, rowId: string): void {
  runtime.unkept.get(dir)?.delete(rowId);
  if (!(runtime.leases.has(dir) && isRowId(rowId))) {
    return;
  }
  try {
    removeRowSync(dir, rowId);
  } catch (error: unknown) {
    runtime.options.log(`seatd-pipe: a row's record could not be removed (${describeError(error)})`);
  }
}

/**
 * The connection of `dir` closed: every row it still showed and did not record is lost, and listed as running, which
 * is what Desktop was last told of it. How many there were.
 */
function loseUnkept(runtime: Runtime, dir: string): number {
  const unkept = runtime.unkept.get(dir);
  runtime.unkept.delete(dir);
  if (unkept === undefined || unkept.size === 0) {
    return 0;
  }
  for (const row of unkept.values()) {
    runtime.lost.set(row.rowId, { dir, row });
    if (!runtime.listed.has(row.rowId)) {
      runtime.listed.set(row.rowId, {
        taskId: row.rowId,
        taskType: "local_bash",
        description: runtime.descriptions.get(row.rowId) ?? carriedLabelOf(row.rowId),
      });
    }
  }
  runtime.options.log(
    `seatd-pipe: ${unkept.size} row(s) of a closed connection were not recorded; they are shown as unresolved`,
  );
  return unkept.size;
}

/** Whether a row of the folder's connection was lost: the folder is then evidence, and is not removed here. */
function hasLostIn(runtime: Runtime, dir: string): boolean {
  return [...runtime.lost.values()].some((lost) => lost.dir === dir);
}

export { hasLostIn, loseUnkept, noteRow, noteRowEnded };
