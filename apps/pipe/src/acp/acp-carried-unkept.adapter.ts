import { removeRowSync, writeRowSync } from "../adapters/host-files/launch-carry-files.adapter.ts";
import { type LostRow, type Runtime, rememberNames } from "./acp-carried-folders.adapter.ts";
import { carriedLabelOf } from "./acp-carried-launches.policy.ts";
import { DOUBT_WORDS, doubtOf, rowIn } from "./acp-carried-reads.adapter.ts";
import { type CarriedRowRecord, isRecordableRow, isRowId, rowTextOf } from "./acp-carried-records.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import type { WitnessedRow } from "./acp-task-lifecycle.types.ts";

/*
 * The rows of a live connection as its folder records them (`acp-connection-witnesses.adapter.ts`), and the ones
 * nothing records.
 *
 * A row is recoverable only by its record: a later connection, or a later translator, knows a command that outlived
 * its connection by what the folder says of its row and nothing else. A row is not recorded when its connection has
 * no witness at all, when its folder is not held under a lease, when what it is known by are no names a record takes,
 * or when the write failed. Such a row is not dropped: it is held here while its connection is open, and when the
 * connection closes with the row still shown it is lost. A lost row stays listed and says that its state is not
 * known; nothing is looked up, watched, stopped or removed through it (`acp-carried-held.adapter.ts`), for as long as
 * this translator runs. No later translator is told of it: there is nothing written for one to read.
 *
 * What a folder recorded of a row before a write of it failed is not what the row is now, so it is removed where it
 * can be: an earlier record must never stand for a later state that could not be written.
 *
 * A record is replaced or removed only when what lies under the row's id reads, then, as the very record this
 * translator last wrote there (`recordedIn`). That a row ended, or changed, says what Desktop is shown; it does not
 * say whose bytes are in the folder. A record that cannot be read, or reads as another, is left exactly as it is, and
 * the row is held as one nothing records: when the connection closes the folder is kept with it, as unproven
 * (`acp-carried-retire.adapter.ts`).
 *
 * Every row a connection shows is kept here while the connection is open, recorded or not, with every name it is
 * shown under (`Runtime.shown`, `Runtime.names`). When the connection closes its rows are carried from that, before
 * anything is read of its folder (`carryShown`): what Desktop was last shown, and the names an earlier command may
 * still be spoken of by, never depend on a record being readable at that moment.
 */

/** A row as its record holds it: what it was shown as is kept apart, and never written. */
function recordOf(row: CarriedRowRecord): CarriedRowRecord {
  return {
    generation: row.generation,
    rowId: row.rowId,
    toolUseId: row.toolUseId,
    launchName: row.launchName,
    launch: row.launch,
    taskType: row.taskType,
    isBackgrounded: row.isBackgrounded,
    invocation: row.invocation,
    task: row.task,
    stop: row.stop,
  };
}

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
 * The record this translator last wrote of a row of the open connection whose rows are held under `held`, which is
 * what its folder holds under the row's id unless something else changed it; nothing for a row it recorded nothing of.
 */
function recordedIn(runtime: Runtime, held: string, rowId: string): CarriedRowRecord | undefined {
  if (runtime.unkept.get(held)?.has(rowId) === true) {
    return undefined;
  }
  return runtime.shown.get(held)?.get(rowId);
}

/**
 * Why what the folder holds under a row's id is not what this translator last wrote there (`recorded`); nothing when
 * it is, or when it wrote nothing and nothing is there. Only then may the record be replaced or removed.
 */
function doubtIn(
  dir: string,
  row: { readonly rowId: string; readonly generation: string },
  recorded: CarriedRowRecord | undefined,
): string | undefined {
  const doubt = doubtOf(recorded, rowIn({ dir, generation: row.generation }, row.rowId));
  if (doubt === undefined) {
    return undefined;
  }
  return DOUBT_WORDS[doubt];
}

/**
 * Why the row is not recorded in the folder now; nothing when it is. What the folder holds under the row's id is
 * asked first: when it is not what this translator last wrote there, nothing is written over it or removed. A folder
 * held under its lease is otherwise left with no earlier record of the row, where that can be removed.
 */
function unrecordedReasonOf(
  runtime: Runtime,
  dir: string,
  noted: { readonly row: CarriedRowRecord; readonly recorded: CarriedRowRecord | undefined },
): string | undefined {
  const { row, recorded } = noted;
  if (!runtime.leases.has(dir)) {
    return "its connection's folder is not held";
  }
  if (!isRowId(row.rowId)) {
    return "it is known by no name a record takes";
  }
  const doubt = doubtIn(dir, row, recorded);
  if (doubt !== undefined) {
    return `${doubt}, and it is left as it is`;
  }
  let why: string | undefined = "it is known by no name a record takes";
  if (isRecordableRow(row)) {
    why = writeFailureOf(dir, row);
  }
  if (why !== undefined && recorded !== undefined) {
    // The record there is the one this translator wrote, read a moment ago: it is not what the row is now.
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
 * Desktop is shown the row under these names and with these words, on a connection still open whose rows are held
 * under `held`.
 */
function noteShown(
  runtime: Runtime,
  held: string,
  row: CarriedRowRecord & { readonly description: string },
): void {
  runtime.descriptions.set(row.rowId, row.description);
  const names = runtime.names.get(row.rowId) ?? new Set<string>();
  runtime.names.set(row.rowId, names);
  names.add(row.toolUseId).add(row.launchName);
  const shown = runtime.shown.get(held) ?? new Map<string, CarriedRowRecord>();
  runtime.shown.set(held, shown);
  shown.set(row.rowId, recordOf(row));
}

/** Holds the row as one nothing records, under what its connection's rows are held by. Said once for each row. */
function hold(
  runtime: Runtime,
  held: string,
  unrecorded: { readonly row: CarriedRowRecord; readonly why: string },
): void {
  const { row, why } = unrecorded;
  const unkept = runtime.unkept.get(held) ?? new Map<string, CarriedRowRecord>();
  runtime.unkept.set(held, unkept);
  if (!unkept.has(row.rowId)) {
    runtime.options.log(
      `seatd-pipe: a row is not recorded (${why}); its state will not be known once its connection closes`,
    );
  }
  unkept.set(row.rowId, row);
}

/**
 * Desktop is shown a row of the open connection whose folder is `dir`, or what is known of its launch changed: the
 * row is recorded in the folder, or held here as one the folder does not record.
 */
function noteRow(
  runtime: Runtime,
  dir: string,
  row: CarriedRowRecord & { readonly description: string },
): void {
  const recorded = recordedIn(runtime, dir, row.rowId);
  noteShown(runtime, dir, row);
  const why = unrecordedReasonOf(runtime, dir, { row, recorded });
  if (why === undefined) {
    runtime.unkept.get(dir)?.delete(row.rowId);
    return;
  }
  hold(runtime, dir, { row: recordOf(row), why });
}

/**
 * The row was told its end on its own connection: nothing of it is kept. Its record is removed when it is the one
 * this translator wrote. Anything else under its id is left as it is, and said: the row's end is not proof of whose
 * record that is.
 */
function noteRowEnded(runtime: Runtime, dir: string, rowId: string): void {
  const recorded = recordedIn(runtime, dir, rowId);
  runtime.shown.get(dir)?.delete(rowId);
  runtime.unkept.get(dir)?.delete(rowId);
  runtime.names.delete(rowId);
  const generation = recorded?.generation ?? runtime.made.get(dir)?.generation;
  if (!(runtime.leases.has(dir) && isRowId(rowId)) || generation === undefined) {
    return;
  }
  const doubt = doubtIn(dir, { rowId, generation }, recorded);
  if (doubt !== undefined) {
    runtime.options.log(
      `seatd-pipe: a row ended, and what its folder holds under its id is left as it is (${doubt})`,
    );
    return;
  }
  if (recorded === undefined) {
    return;
  }
  try {
    removeRowSync(dir, rowId);
  } catch (error: unknown) {
    runtime.options.log(`seatd-pipe: a row's record could not be removed (${describeError(error)})`);
  }
}

/** The rows a closed connection still showed, and which of them nothing records. */
interface ShownRows {
  readonly shown: ReadonlyMap<string, CarriedRowRecord>;
  readonly unkept: ReadonlyMap<string, CarriedRowRecord>;
}

/**
 * The connection whose rows were held under `held` closed. Every row it still showed is carried from what this
 * translator knows of it, before anything is read of its folder: each of its names is an earlier connection's from
 * now on, and it is listed as running, which is what Desktop was last told of it. The rows are answered for the
 * caller to settle what records each: none is held for the connection any more.
 */
function carryShown(runtime: Runtime, held: string): ShownRows {
  const shown = runtime.shown.get(held) ?? new Map<string, CarriedRowRecord>();
  const unkept = runtime.unkept.get(held) ?? new Map<string, CarriedRowRecord>();
  runtime.shown.delete(held);
  runtime.unkept.delete(held);
  for (const row of shown.values()) {
    rememberNames(runtime, row);
    if (!runtime.listed.has(row.rowId)) {
      runtime.listed.set(row.rowId, {
        taskId: row.rowId,
        taskType: "local_bash",
        description: runtime.descriptions.get(row.rowId) ?? carriedLabelOf(row.rowId),
      });
    }
  }
  return { shown, unkept };
}

/**
 * Holds a row as one nothing may be done through. A row of its id already held so for another connection is a second
 * claim on the id: the row is then nobody's, for as long as this translator runs.
 */
function loseRow(runtime: Runtime, lost: LostRow): void {
  const earlier = runtime.lost.get(lost.row.rowId);
  if (earlier !== undefined && earlier.dir !== lost.dir) {
    runtime.disputed.add(lost.row.rowId);
  }
  runtime.lost.set(lost.row.rowId, lost);
}

/**
 * Rows that outlived the connection whose rows were held under `held`, with no record of them that could be
 * verified: each is lost, which is to stay listed and say that its state is not known for as long as this translator
 * runs, whatever is written or becomes readable later.
 */
function loseRows(
  runtime: Runtime,
  held: string,
  lost: { readonly rows: readonly CarriedRowRecord[]; readonly why: LostRow["why"] },
): void {
  if (lost.rows.length === 0) {
    return;
  }
  for (const row of lost.rows) {
    loseRow(runtime, { dir: held, row, why: lost.why });
  }
  runtime.options.log(
    `seatd-pipe: ${lost.rows.length} row(s) of a closed connection were not recorded; they are shown as unresolved`,
  );
}

/** What a connection that has no witness is told of the rows Desktop is shown for its commands, and of its end. */
interface UnwitnessedRows {
  noteRow(row: WitnessedRow): void;
  noteRowEnded(rowId: string): void;
  /** The connection closed: the rows it still showed are lost. */
  close(): void;
}

/**
 * The rows of the connection `generation`, which has no witness: no launch of it is recorded, and no folder is its.
 * Its rows are held under a name that is no folder's, so nothing is read, written or removed for them, and are lost
 * with the connection as rows whose launch was never recorded.
 */
function unwitnessedRowsOf(runtime: Runtime, generation: string): UnwitnessedRows {
  const held = `no witness: ${generation}`;
  let isOpen = true;
  return {
    noteRow: (shown: WitnessedRow): void => {
      if (isOpen) {
        const row = { ...shown, generation };
        noteShown(runtime, held, row);
        hold(runtime, held, { row: recordOf(row), why: "its connection has no witness" });
      }
    },
    noteRowEnded: (rowId: string): void => {
      if (isOpen) {
        runtime.shown.get(held)?.delete(rowId);
        runtime.unkept.get(held)?.delete(rowId);
        runtime.names.delete(rowId);
      }
    },
    close: (): void => {
      if (isOpen) {
        isOpen = false;
        loseRows(runtime, held, { rows: [...carryShown(runtime, held).shown.values()], why: "unidentified" });
      }
    },
  };
}

/** Whether a row of the folder's connection was lost: the folder is then evidence, and is not removed here. */
function hasLostIn(runtime: Runtime, dir: string): boolean {
  return [...runtime.lost.values()].some((lost) => lost.dir === dir);
}

export type { UnwitnessedRows };
export { carryShown, hasLostIn, loseRow, loseRows, noteRow, noteRowEnded, unwitnessedRowsOf };
