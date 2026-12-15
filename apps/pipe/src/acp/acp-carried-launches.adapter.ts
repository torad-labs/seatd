import { readRowSync, removeRowSync } from "../adapters/host-files/launch-carry-files.adapter.ts";
import {
  beginFolder,
  discardFolder,
  ownerIn,
  type Runtime,
  type RuntimeFoldersOptions,
  rowsIn,
  unheldDirsOf,
  type WitnessRoot,
  witnessRootsOf,
} from "./acp-carried-folders.adapter.ts";
import {
  carriedRowsOf,
  carriedRowUnder,
  removableRow,
  stateOf,
  stop,
  watch,
} from "./acp-carried-held.adapter.ts";
import type { AskedSession } from "./acp-carried-launches.policy.ts";
import { type CarriedRowRecord, isRowId, rowOf } from "./acp-carried-records.policy.ts";
import { releaseFolders, retireFolder, takeOverFolders } from "./acp-carried-takeover.adapter.ts";
import {
  hasLostIn,
  noteRow,
  noteRowEnded,
  type UnwitnessedRows,
  unwitnessedRowsOf,
} from "./acp-carried-unkept.adapter.ts";
import { describeError } from "./acp-error.policy.ts";
import type {
  CarriedLaunches,
  CarriedRow,
  CarriedState,
  CommandStopResult,
  RowPlace,
} from "./acp-session-deps.types.ts";
import type { ActiveTaskSummary } from "./acp-task.types.ts";

/*
 * The runtime folders one translator holds beyond the connections that made them (`acp-carried-launches.policy.ts`):
 * a closed connection's folder while it records a row, and the folders taken over from an earlier translator of the
 * same session (`acp-carried-takeover.adapter.ts`). A command in one is reached by its row alone: the row's record
 * names its launch, the launch's record names one life of one pid, and the stop core signals that life's group or
 * nothing (`acp-command-stop.adapter.ts`). A folder kept here is held by its lease, so nobody else writes to it or
 * takes it while this translator runs (`acp-carried-folders.adapter.ts`).
 */

interface RuntimeFolders {
  /** Where a witness's folder is made, in the order they are tried. */
  readonly roots: readonly WitnessRoot[];
  /**
   * Takes the lease of a folder about to be made at `dir` for the connection `generation`, and answers its owner
   * record; nothing when the folder may not outlive its connection.
   */
  begin(dir: string, generation: string): string | undefined;
  /**
   * Desktop is shown a row of the open connection whose folder is `dir`: it is recorded there when the folder is
   * held under its lease and the record can be written, and is otherwise held as a row the folder does not record.
   */
  noteRow(dir: string, row: CarriedRowRecord & { readonly description: string }): void;
  /** That row was told its end on its own connection. */
  noteRowEnded(dir: string, rowId: string): void;
  /** The rows of the connection `generation`, which has no witness: held while it is open, and lost with it. */
  unwitnessed(generation: string): UnwitnessedRows;
  /** A connection closed, or its folder could not be made: the folder is kept while it records a row. */
  retire(dir: string): void;
  /** Takes over the folders an earlier translator of `asked`'s session left, then sweeps what nobody can use. */
  takeOver(asked: AskedSession): { readonly swept: Promise<void> };
  /** Lets go of every folder held, for a process that is exiting. */
  release(): void;
  readonly carried: CarriedLaunches;
}

function forget(runtime: Runtime, rowId: string): void {
  if (runtime.lost.has(rowId)) {
    // A row lost with its connection is never told an end: it stays listed, and nothing of it is removed.
    return;
  }
  runtime.descriptions.delete(rowId);
  runtime.listed.delete(rowId);
  // A row two folders record, or one of a folder whose records are unproven, is never removed: it is evidence.
  const held = removableRow(runtime, rowId);
  if (held === undefined) {
    return;
  }
  const { dir, generation } = held.kept;
  removeRowSync(dir, rowId);
  const left = rowsIn(dir, generation);
  // A folder is removed only when it is read whole and records no row: one that could not be read may record one.
  // One whose connection lost a row is what is left of that row's command, and stays for whoever can verify it.
  if (left.isComplete && left.rows.length === 0 && !hasLostIn(runtime, dir)) {
    discardFolder(runtime, dir);
  }
}

/**
 * What one folder says of a row it may record: nothing, a record this build reads as a row of the folder, or one it
 * does not. A folder this translator holds records the rows of its own connection alone, by that generation.
 */
function rowRecordIn(
  folder: { readonly dir: string; readonly generation?: string | undefined },
  rowId: string,
): "absent" | "row" | "unversioned" | "unread" {
  const read = readRowSync(folder.dir, rowId);
  if (read.kind === "absent") {
    return "absent";
  }
  if (read.kind !== "record") {
    return "unread";
  }
  const row = rowOf(read.text);
  if (row === undefined || (folder.generation !== undefined && row.generation !== folder.generation)) {
    return "unversioned";
  }
  return "row";
}

/**
 * Where a row this translator does not hold is recorded. Every folder under the recovery roots is asked, its own
 * included, however many there are: one that could not be read, or a root that could not be listed, leaves the row's
 * absence unproven, and it is then said to be unread.
 */
function whereIs(runtime: Runtime, rowId: string): RowPlace {
  if (!isRowId(rowId)) {
    return "absent";
  }
  let place: RowPlace = "absent";
  try {
    const unheld = unheldDirsOf(runtime);
    if (!unheld.isComplete) {
      // A root that could not be listed may hold the row: that it is nowhere is not known.
      place = "unread";
    }
    const folders = [
      ...[...runtime.kept.values()].map((kept) => ({
        dir: kept.dir,
        generation: kept.generation,
        isKept: true,
      })),
      ...unheld.dirs.map((dir) => ({ dir, generation: undefined, isKept: false })),
    ];
    for (const folder of folders) {
      const found = rowRecordIn(folder, rowId);
      if (found === "row" && !folder.isKept && ownerIn(runtime, folder.dir) !== undefined) {
        return "elsewhere";
      }
      if (found === "unread" || (found === "row" && folder.isKept)) {
        // Unread, or a row of a folder held here that its rows did not list a moment ago: it is asked again.
        place = "unread";
      } else if (found !== "absent" && place === "absent") {
        // A record that is no row of this build's, or lies in a folder that names no owner: nothing is known of it.
        place = "unversioned";
      }
    }
  } catch (error: unknown) {
    runtime.options.log(`seatd-pipe: the runtime folders could not be searched (${describeError(error)})`);
    return "unread";
  }
  return place;
}

/** Whether a row still held for an earlier connection, recorded or lost, is known by the name. */
function isCarriedName(runtime: Runtime, name: string): boolean {
  const isNamed = (row: CarriedRowRecord): boolean => row.toolUseId === name || row.launchName === name;
  return (
    [...runtime.lost.values()].some((lost) => isNamed(lost.row)) ||
    [...runtime.kept.values()].some((kept) => rowsIn(kept.dir, kept.generation).rows.some(isNamed))
  );
}

function carriedOf(runtime: Runtime): CarriedLaunches {
  return {
    rows: (): readonly CarriedRow[] => carriedRowsOf(runtime),
    rowOf: (rowId: string): CarriedRow | undefined => carriedRowUnder(runtime, rowId),
    stateOf: (rowId: string): Promise<CarriedState | undefined> => stateOf(runtime, rowId),
    stop: (rowId: string): Promise<CommandStopResult | undefined> => stop(runtime, rowId),
    watch: (rowId: string): Promise<boolean> | undefined => watch(runtime, rowId),
    list: (row: ActiveTaskSummary): void => {
      runtime.listed.set(row.taskId, row);
    },
    listed: (): readonly ActiveTaskSummary[] => [...runtime.listed.values()],
    forget: (rowId: string): void => forget(runtime, rowId),
    whereIs: (rowId: string): RowPlace => whereIs(runtime, rowId),
    isCarriedName: (name: string): boolean => isCarriedName(runtime, name),
    wasCarriedName: (name: string): boolean => runtime.carriedNames.has(name) || isCarriedName(runtime, name),
  };
}

function createRuntimeFolders(options: RuntimeFoldersOptions): RuntimeFolders {
  const runtime: Runtime = {
    options,
    roots: witnessRootsOf(options.bases),
    leases: new Map(),
    made: new Map(),
    kept: new Map(),
    descriptions: new Map(),
    listed: new Map(),
    unkept: new Map(),
    lost: new Map(),
    names: new Map(),
    carriedNames: new Set(),
  };
  return {
    roots: runtime.roots,
    begin: (dir: string, generation: string): string | undefined => beginFolder(runtime, dir, generation),
    noteRow: (dir: string, row: CarriedRowRecord & { readonly description: string }): void =>
      noteRow(runtime, dir, row),
    noteRowEnded: (dir: string, rowId: string): void => noteRowEnded(runtime, dir, rowId),
    unwitnessed: (generation: string): UnwitnessedRows => unwitnessedRowsOf(runtime, generation),
    retire: (dir: string): void => retireFolder(runtime, dir),
    takeOver: (asked: AskedSession): { readonly swept: Promise<void> } => takeOverFolders(runtime, asked),
    release: (): void => releaseFolders(runtime),
    carried: carriedOf(runtime),
  };
}

export type { RuntimeFolders };
export { createRuntimeFolders };
