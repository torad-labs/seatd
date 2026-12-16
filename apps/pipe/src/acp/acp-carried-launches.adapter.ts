import { listRowIdsSync, removeRowSync } from "../adapters/host-files/launch-carry-files.adapter.ts";
import { isOwnerProven, isRefused } from "./acp-carried-claims.adapter.ts";
import {
  beginFolder,
  discardFolder,
  type KeptFolder,
  markUnproven,
  type Runtime,
  type RuntimeFoldersOptions,
  type WitnessRoot,
  witnessRootsOf,
} from "./acp-carried-folders.adapter.ts";
import {
  carriedRowsOf,
  carriedRowUnder,
  heldRow,
  removableRow,
  stateOf,
  stop,
} from "./acp-carried-held.adapter.ts";
import type { AskedSession } from "./acp-carried-launches.policy.ts";
import { whereIs } from "./acp-carried-places.adapter.ts";
import type { CarriedRowRecord } from "./acp-carried-records.policy.ts";
import { refuseOpenLaunch } from "./acp-carried-refusals.adapter.ts";
import { retireFolder } from "./acp-carried-retire.adapter.ts";
import { statesOf, watch } from "./acp-carried-states.adapter.ts";
import { releaseFolders, takeOverFolders } from "./acp-carried-takeover.adapter.ts";
import {
  hasLostIn,
  noteRow,
  noteRowEnded,
  type UnwitnessedRows,
  unwitnessedRowsOf,
} from "./acp-carried-unkept.adapter.ts";
import { describeError } from "./acp-error.policy.ts";
import type {
  CarriedFound,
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
  /**
   * A launch of the open connection whose folder is `dir` is nobody's from now on: recorded so in the folder, by the
   * one record of it, before the rows that were bound to it are recorded again.
   */
  refuseLaunch(dir: string, token: string): void;
  /** The rows of the connection `generation`, which has no witness: held while it is open, and lost with it. */
  unwitnessed(generation: string): UnwitnessedRows;
  /** A connection closed, or its folder could not be made: the folder is kept while it records a row. */
  retire(dir: string): void;
  /**
   * Takes over the folders an earlier translator of `asked`'s session left, then sweeps what nobody can use: `taken`
   * settles when every folder was looked at, and `swept` after it.
   */
  takeOver(asked: AskedSession): { readonly taken: Promise<void>; readonly swept: Promise<void> };
  /** Lets go of every folder held, for a process that is exiting. */
  release(): void;
  readonly carried: CarriedLaunches;
}

/**
 * Removes a folder this translator keeps once it is proven to record nothing: no row is retained for it, none of its
 * connection's was lost, its records are known whole, its owner record reads as the one it was kept by, and its rows,
 * listed now, are none. The owner record is asked first: a folder that does not prove itself is not removed for
 * recording no row. A name left under its rows that is no row this translator knew of is not nothing either: the
 * folder is then unproven, and stays.
 */
function discardIfEmpty(runtime: Runtime, kept: KeptFolder): void {
  if (kept.members.size > 0 || kept.isUnproven || hasLostIn(runtime, kept.dir)) {
    return;
  }
  if (!isOwnerProven(runtime, kept)) {
    markUnproven(runtime, kept, "its owner record does not read as the one it was kept by");
    return;
  }
  const left = listRowIdsSync(kept.dir);
  if (left.isComplete && left.names.length === 0) {
    discardFolder(runtime, kept.dir);
  } else {
    markUnproven(runtime, kept, "it holds a record that is no row this translator knew of");
  }
}

/**
 * The row has been told its end. True when it is forgotten: its record is removed and it is listed no longer. That
 * is decided on evidence before anything is removed, the listing included: a row is forgotten only while it is the
 * one row of its id, by a record that is there and is what was recorded, in a folder whose records are known whole
 * and whose owner record, read now, is the one this translator wrote (`isOwnerProven`). That its command was seen
 * gone says nothing of whose the records are: the folder is asked again here, whatever was read of it before.
 * A row lost with its connection, one that more than one folder claims, one whose record or folder is not known and
 * one of a launch that rows of two names claim are each left exactly as they are, listed and recorded: they are
 * evidence, and nothing says they ended.
 */
function forget(runtime: Runtime, rowId: string): boolean {
  if (runtime.lost.has(rowId)) {
    return false;
  }
  if (heldRow(runtime, rowId) === undefined) {
    // No folder held lays any claim to the row: there is nothing of it to keep.
    runtime.descriptions.delete(rowId);
    runtime.listed.delete(rowId);
    return true;
  }
  const held = removableRow(runtime, rowId);
  if (held === undefined || isRefused(runtime, held.kept, held.row)) {
    return false;
  }
  if (!isOwnerProven(runtime, held.kept)) {
    markUnproven(runtime, held.kept, "its owner record does not read as the one it was kept by");
    return false;
  }
  try {
    removeRowSync(held.kept.dir, rowId);
  } catch (error: unknown) {
    runtime.options.log(`seatd-pipe: a row's record could not be removed (${describeError(error)})`);
  }
  held.kept.members.delete(rowId);
  runtime.descriptions.delete(rowId);
  runtime.listed.delete(rowId);
  discardIfEmpty(runtime, held.kept);
  return true;
}

/**
 * Whether a row still held for an earlier connection, recorded or lost, is known by the name. It is asked of what
 * the translator retains, and of no record: a row whose record cannot be read just now is still known by its names.
 */
function isCarriedName(runtime: Runtime, name: string): boolean {
  const isNamed = (row: CarriedRowRecord): boolean => row.toolUseId === name || row.launchName === name;
  return (
    [...runtime.lost.values()].some((lost) => isNamed(lost.row)) ||
    [...runtime.kept.values()].some((kept) => [...kept.members.values()].some(isNamed))
  );
}

function carriedOf(runtime: Runtime): CarriedLaunches {
  return {
    settled: (): Promise<void> => runtime.taking,
    rows: (): readonly CarriedRow[] => carriedRowsOf(runtime),
    rowOf: (rowId: string): CarriedRow | undefined => carriedRowUnder(runtime, rowId),
    stateOf: (rowId: string): Promise<CarriedState | undefined> => stateOf(runtime, rowId),
    statesOf: (rowIds: readonly string[]): AsyncIterable<readonly CarriedFound[]> =>
      statesOf(runtime, rowIds),
    stop: (rowId: string): Promise<CommandStopResult | undefined> => stop(runtime, rowId),
    watch: (rowId: string): Promise<boolean> | undefined => watch(runtime, rowId),
    list: (row: ActiveTaskSummary): void => {
      runtime.listed.set(row.taskId, row);
    },
    listed: (): readonly ActiveTaskSummary[] => [...runtime.listed.values()],
    forget: (rowId: string): boolean => forget(runtime, rowId),
    whereIs: (rowId: string): Promise<RowPlace> => whereIs(runtime, rowId),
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
    shown: new Map(),
    unkept: new Map(),
    lost: new Map(),
    names: new Map(),
    carriedNames: new Set(),
    disputed: new Set(),
    taking: Promise.resolve(),
    takingNow: 0,
    epoch: 0,
  };
  return {
    roots: runtime.roots,
    begin: (dir: string, generation: string): string | undefined => beginFolder(runtime, dir, generation),
    noteRow: (dir: string, row: CarriedRowRecord & { readonly description: string }): void =>
      noteRow(runtime, dir, row),
    noteRowEnded: (dir: string, rowId: string): void => noteRowEnded(runtime, dir, rowId),
    refuseLaunch: (dir: string, token: string): void => refuseOpenLaunch(runtime, dir, token),
    unwitnessed: (generation: string): UnwitnessedRows => unwitnessedRowsOf(runtime, generation),
    retire: (dir: string): void => retireFolder(runtime, dir),
    takeOver: (asked: AskedSession): { readonly taken: Promise<void>; readonly swept: Promise<void> } =>
      takeOverFolders(runtime, asked),
    release: (): void => releaseFolders(runtime),
    carried: carriedOf(runtime),
  };
}

export type { RuntimeFolders };
export { createRuntimeFolders };
