import { readRowSync, removeRowSync } from "../adapters/host-files/launch-carry-files.adapter.ts";
import { classIn } from "./acp-carried-class.adapter.ts";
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
  const token = held.kept.launches.launchTokenOf?.(held.row.launchName);
  if (token === "ambiguous") {
    return { outcome: "ambiguous" };
  }
  return await held.kept.launches.stopCommand({ taskId: held.row.launchName, token });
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

/** Whether a folder this translator does not hold records the row: its command is somebody's, and not verified here. */
function isHeldElsewhere(runtime: Runtime, rowId: string): boolean {
  if (!isRowId(rowId)) {
    return false;
  }
  try {
    return unheldDirsOf(runtime).some((dir) => {
      const read = readRowSync(dir, rowId);
      return ownerIn(runtime, dir) !== undefined && read.kind === "record" && rowOf(read.text) !== undefined;
    });
  } catch (error: unknown) {
    runtime.options.log(`seatd-pipe: the runtime folders could not be searched (${describeError(error)})`);
    return false;
  }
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
      const token = held.kept.launches.launchTokenOf?.(held.row.launchName);
      if (token === undefined || token === "ambiguous") {
        return undefined;
      }
      return held.kept.launches.watchCommand?.({ taskId: held.row.launchName, token });
    },
    list: (row: ActiveTaskSummary): void => {
      runtime.listed.set(row.taskId, row);
    },
    listed: (): readonly ActiveTaskSummary[] => [...runtime.listed.values()],
    forget: (rowId: string): void => forget(runtime, rowId),
    isHeldElsewhere: (rowId: string): boolean => isHeldElsewhere(runtime, rowId),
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
