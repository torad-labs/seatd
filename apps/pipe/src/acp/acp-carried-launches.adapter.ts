import { readRowSync, removeRowSync } from "../adapters/host-files/launch-carry-files.adapter.ts";
import { classIn, heldLaunchTokenIn } from "./acp-carried-class.adapter.ts";
import {
  beginFolder,
  discardFolder,
  type KeptFolder,
  ownerIn,
  type Runtime,
  type RuntimeFoldersOptions,
  rowIn,
  rowsIn,
  unheldDirsOf,
  type WitnessRoot,
  witnessRootsOf,
} from "./acp-carried-folders.adapter.ts";
import {
  type AskedSession,
  originScopeOf,
  refusalOf,
  unresolvedWordsOf,
} from "./acp-carried-launches.policy.ts";
import { type CarriedRowRecord, isRowId, rowOf } from "./acp-carried-records.policy.ts";
import { releaseFolders, retireFolder, takeOverFolders } from "./acp-carried-takeover.adapter.ts";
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
  /** Whether this translator holds the folder's lease: only then is anything of it recorded to be kept. */
  holds(dir: string): boolean;
  /** What a row of a live connection said, kept for when its connection is gone. */
  remember(rowId: string, description: string): void;
  /** A connection closed, or its folder could not be made: the folder is kept while it records a row. */
  retire(dir: string): void;
  /** Takes over the folders an earlier translator of `asked`'s session left, then sweeps what nobody can use. */
  takeOver(asked: AskedSession): { readonly swept: Promise<void> };
  /** Lets go of every folder held, for a process that is exiting. */
  release(): void;
  readonly carried: CarriedLaunches;
}

/** A row this translator may act on: recorded in a folder it keeps, whose lease it holds. */
function heldRow(
  runtime: Runtime,
  rowId: string,
): { readonly kept: KeptFolder; readonly row: CarriedRowRecord } | undefined {
  if (!isRowId(rowId)) {
    return undefined;
  }
  for (const kept of runtime.kept.values()) {
    const row = rowIn(kept, rowId);
    if (row !== undefined) {
      return { kept, row };
    }
  }
  return undefined;
}

function carriedRowsOf(runtime: Runtime): readonly CarriedRow[] {
  const rows: CarriedRow[] = [];
  for (const kept of runtime.kept.values()) {
    for (const row of rowsIn(kept.dir, kept.generation).rows) {
      rows.push({
        rowId: row.rowId,
        toolUseId: row.toolUseId,
        taskType: "local_bash",
        isBackgrounded: row.isBackgrounded,
        generation: row.generation,
        description: runtime.descriptions.get(row.rowId),
      });
    }
  }
  return rows;
}

async function stateOf(runtime: Runtime, rowId: string): Promise<CarriedState | undefined> {
  const held = heldRow(runtime, rowId);
  if (held === undefined) {
    return undefined;
  }
  const found = await classIn(runtime, held.kept, held.row);
  if (found.kind === "unresolved") {
    return { kind: "unresolved", words: unresolvedWordsOf(found.reason) };
  }
  return found;
}

/**
 * Stops the row's command, when it is the very process its launch record names, running where the record was made;
 * else answers what it is, and signals nothing. The stop core verifies the process again before it signals.
 */
async function stop(runtime: Runtime, rowId: string): Promise<CommandStopResult | undefined> {
  const held = heldRow(runtime, rowId);
  if (held === undefined) {
    return undefined;
  }
  const found = await classIn(runtime, held.kept, held.row);
  if (found.kind !== "restored") {
    return { outcome: refusalOf(found) };
  }
  const token = heldLaunchTokenIn(runtime, held.kept, held.row);
  if (token === "ambiguous") {
    return { outcome: "ambiguous" };
  }
  return await held.kept.launches.stopCommand({ taskId: held.row.rowId, token });
}

function forget(runtime: Runtime, rowId: string): void {
  runtime.descriptions.delete(rowId);
  runtime.listed.delete(rowId);
  const held = heldRow(runtime, rowId);
  if (held === undefined) {
    return;
  }
  const { dir, generation } = held.kept;
  removeRowSync(dir, rowId);
  const left = rowsIn(dir, generation);
  // A folder is removed only when it is read whole and records no row: one that could not be read may record one.
  if (left.isComplete && left.rows.length === 0) {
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
 * included: one that could not be read leaves the row's absence unproven, and it is then said to be unread.
 */
function whereIs(runtime: Runtime, rowId: string): RowPlace {
  if (!isRowId(rowId)) {
    return "absent";
  }
  let place: RowPlace = "absent";
  try {
    const folders = [
      ...[...runtime.kept.values()].map((kept) => ({
        dir: kept.dir,
        generation: kept.generation,
        isKept: true,
      })),
      ...unheldDirsOf(runtime).map((dir) => ({ dir, generation: undefined, isKept: false })),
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

function carriedOf(runtime: Runtime): CarriedLaunches {
  return {
    rows: (): readonly CarriedRow[] => carriedRowsOf(runtime),
    stateOf: (rowId: string): Promise<CarriedState | undefined> => stateOf(runtime, rowId),
    stop: (rowId: string): Promise<CommandStopResult | undefined> => stop(runtime, rowId),
    watch: (rowId: string): Promise<boolean> | undefined => {
      const held = heldRow(runtime, rowId);
      if (held === undefined || originScopeOf(held.kept.origin, runtime.options.host) !== "same") {
        return undefined;
      }
      const token = heldLaunchTokenIn(runtime, held.kept, held.row);
      if (token === undefined || token === "ambiguous") {
        return undefined;
      }
      return held.kept.launches.watchCommand?.({ taskId: held.row.rowId, token });
    },
    list: (row: ActiveTaskSummary): void => {
      runtime.listed.set(row.taskId, row);
    },
    listed: (): readonly ActiveTaskSummary[] => [...runtime.listed.values()],
    forget: (rowId: string): void => forget(runtime, rowId),
    whereIs: (rowId: string): RowPlace => whereIs(runtime, rowId),
    isCarriedName: (name: string): boolean =>
      [...runtime.kept.values()].some((kept) =>
        rowsIn(kept.dir, kept.generation).rows.some(
          (row) => row.toolUseId === name || row.launchName === name,
        ),
      ),
  };
}

function createRuntimeFolders(options: RuntimeFoldersOptions): RuntimeFolders {
  const runtime: Runtime = {
    options,
    roots: witnessRootsOf(options.bases),
    leases: new Map(),
    kept: new Map(),
    descriptions: new Map(),
    listed: new Map(),
  };
  return {
    roots: runtime.roots,
    begin: (dir: string, generation: string): string | undefined => beginFolder(runtime, dir, generation),
    holds: (dir: string): boolean => runtime.leases.has(dir),
    remember: (rowId: string, description: string): void => {
      runtime.descriptions.set(rowId, description);
    },
    retire: (dir: string): void => retireFolder(runtime, dir),
    takeOver: (asked: AskedSession): { readonly swept: Promise<void> } => takeOverFolders(runtime, asked),
    release: (): void => releaseFolders(runtime),
    carried: carriedOf(runtime),
  };
}

export type { RuntimeFolders };
export { createRuntimeFolders };
