import type { HeldPathLease, PathLease } from "@seatd/host/path-lease.port";
import type { ProcessFacts } from "@seatd/host/process-facts.port";
import {
  ensureRecoveryRootSync,
  listLaunchWitnessDirsSync,
  readOwnerSync,
  readRowSync,
  readRowsSync,
  type WitnessDirs,
} from "../adapters/host-files/launch-carry-files.adapter.ts";
import { removeLaunchWitnessDirSync } from "../adapters/host-files/launch-witness-files.adapter.ts";
import {
  type CarriedRowRecord,
  type FolderOrigin,
  type FolderOwner,
  type FolderSession,
  ownerOf,
  ownerTextOf,
  rowOf,
} from "./acp-carried-records.policy.ts";
import { type WitnessLaunches, witnessLaunchesOf } from "./acp-command-stop.adapter.ts";
import { describeError } from "./acp-error.policy.ts";
import type { ArrivalForm } from "./acp-launch-identity.policy.ts";
import type { ActiveTaskSummary } from "./acp-task.types.ts";

/*
 * The runtime folders one translator holds (`acp-carried-launches.policy.ts`), as they are held and read.
 *
 * A folder has one holder: the process that has its lease (`PathLease`), which the host gives back when that process
 * ends, however it ends, and never because time has passed. The translator that makes a folder takes its lease
 * before the folder is there and keeps it while a connection uses the folder and for as long after as the folder
 * records a row. Nothing here writes to a folder, takes it over or removes it without its lease in hand, and whoever
 * takes the lease of a folder another translator held reads the folder again under it. A translator that hangs holds
 * its folders; nothing tells it from one that works, and nothing needs to.
 *
 * What a folder records is read from the folder each time it is asked; what the host says of a recorded command is
 * `acp-carried-class.adapter.ts`.
 */

interface RuntimeFoldersOptions {
  /** The runtime folders, in the order a witness tries them: the translator's own, whatever its `agy` is given. */
  readonly bases: readonly string[];
  /** The session this translator runs, written on the folders it makes and takes over. */
  readonly session: FolderSession;
  /** The host's process reads; none on a platform seatd does not run on, where nothing is verified or kept. */
  facts(): ProcessFacts | undefined;
  readonly host: { readonly pidDomain: string | undefined; readonly bootId: string | undefined };
  /** The form this host writes its own starts in; the platform's unless given. */
  readonly ownForm?: ArrivalForm | undefined;
  /** What a folder is held by; none where the host has no lease, and then no folder outlives its connection. */
  readonly lease: PathLease | undefined;
  log(line: string): void;
}

/** A folder this translator holds that no live connection uses. */
interface KeptFolder {
  readonly dir: string;
  readonly generation: string;
  /** Where the folder's launches were recorded, as its owner record has said since it was made. */
  readonly origin: FolderOrigin;
  readonly launches: WitnessLaunches;
  /**
   * The folder's records could not be read whole when it was kept: what it records is kept and shown as of a state
   * not known, and nothing is done through it or removed from it.
   */
  readonly isUnproven: boolean;
}

/** Where a witness's folder is made: a root, and whether folders under it may outlive their connection. */
interface WitnessRoot {
  readonly root: string;
  /** The root is this user's own recovery root, which later translators list. */
  readonly isCarried: boolean;
}

interface Runtime {
  readonly options: RuntimeFoldersOptions;
  /** Where folders are made and looked for, settled once: no later environment moves them. */
  readonly roots: readonly WitnessRoot[];
  /** The lease of every folder this translator holds: its open connections' and the ones it keeps. */
  readonly leases: Map<string, HeldPathLease>;
  /** What this translator wrote of each folder it made, when it took the folder's lease. */
  readonly made: Map<string, FolderOwner>;
  readonly kept: Map<string, KeptFolder>;
  readonly descriptions: Map<string, string>;
  /** The carried rows Desktop is shown now, by row. */
  readonly listed: Map<string, ActiveTaskSummary>;
  /** The rows each open connection shows that nothing records, by its folder (or its own name, with none) and by row. */
  readonly unkept: Map<string, Map<string, CarriedRowRecord>>;
  /** The rows that outlived their connection with no record of them (`acp-carried-unkept.adapter.ts`), by row. */
  readonly lost: Map<string, LostRow>;
  /** Every name each row of an open connection has been shown under, by row: its names can change while it is shown. */
  readonly names: Map<string, Set<string>>;
  /**
   * Every name of every row that outlived its connection here: the id Desktop knew it by, and each name `agy` gave its
   * invocation. Kept for as long as this translator runs, whatever became of the row since.
   */
  readonly carriedNames: Set<string>;
}

/** A row that outlived its connection with no record of it. */
interface LostRow {
  /** What its connection's rows were held under: the connection's folder, or its own name when it had none. */
  readonly dir: string;
  readonly row: CarriedRowRecord;
  /** `unidentified` when its connection had no witness, so that no launch of it was ever recorded. */
  readonly why: "unverified" | "unidentified";
}

/**
 * The row outlived its connection: every name it has had is an earlier connection's from now on. A row another
 * translator left is known by the names its record holds alone.
 */
function rememberNames(runtime: Runtime, row: CarriedRowRecord): void {
  for (const name of [row.toolUseId, row.launchName, ...(runtime.names.get(row.rowId) ?? [])]) {
    runtime.carriedNames.add(name);
  }
  runtime.names.delete(row.rowId);
}

/**
 * The roots of a translator's folders: under each runtime folder, this user's own recovery root when one can be had,
 * and the runtime folder itself otherwise, where a folder is removed whole with its connection as it always was.
 */
function witnessRootsOf(bases: readonly string[]): readonly WitnessRoot[] {
  return [...new Set(bases)].map((base) => {
    const root = ensureRecoveryRootSync(base);
    if (root === undefined) {
      return { root: base, isCarried: false };
    }
    return { root, isCarried: true };
  });
}

function factsOf(options: RuntimeFoldersOptions): ProcessFacts | undefined {
  try {
    return options.facts();
  } catch (error: unknown) {
    options.log(`seatd-pipe: the host's process reads could not be made (${describeError(error)})`);
    return undefined;
  }
}

/**
 * Takes the lease of a folder about to be made at `dir` for the connection `generation`, and answers the folder's
 * owner record; nothing when the lease is not to be had, and then the folder is removed whole with its connection.
 */
function beginFolder(runtime: Runtime, dir: string, generation: string): string | undefined {
  const { options } = runtime;
  const begun = options.lease?.begin(dir);
  if (begun === undefined) {
    return undefined;
  }
  if (!begun.ok) {
    options.log(`seatd-pipe: a runtime folder's lease could not be taken (${begun.error.detail})`);
    return undefined;
  }
  runtime.leases.set(dir, begun.value);
  const owner: FolderOwner = { generation, origin: options.host, session: options.session };
  runtime.made.set(dir, owner);
  return ownerTextOf(owner);
}

/** Removes a folder this translator holds, with everything it keeps of it, and gives its lease back for good. */
function discardFolder(runtime: Runtime, dir: string): void {
  runtime.kept.get(dir)?.launches.close();
  runtime.kept.delete(dir);
  runtime.made.delete(dir);
  const lease = runtime.leases.get(dir);
  runtime.leases.delete(dir);
  try {
    removeLaunchWitnessDirSync(dir);
  } finally {
    // With the folder gone the lease names nothing; were the folder still there, it is left for whoever sweeps it.
    lease?.retire();
  }
}

/** A folder's owner record, as it was read. */
interface OwnerRead {
  readonly owner: FolderOwner;
}

/** The folder's owner record; nothing for a folder with none this build reads, or none readable. */
function ownerIn(runtime: Runtime, dir: string): OwnerRead | undefined {
  const read = readOwnerSync(dir);
  if (read.kind === "refused") {
    runtime.options.log(`seatd-pipe: a runtime folder's owner could not be read (${read.why})`);
  }
  if (read.kind !== "record") {
    return undefined;
  }
  const owner = ownerOf(read.text);
  if (owner === undefined) {
    return undefined;
  }
  return { owner };
}

/** A folder's row records, and whether they are all of them: `isComplete` is false when any could not be read. */
interface RowsRead {
  readonly rows: readonly CarriedRowRecord[];
  readonly isComplete: boolean;
}

function rowsIn(dir: string, generation: string): RowsRead {
  const read = readRowsSync(dir);
  const rows: CarriedRowRecord[] = [];
  let { isComplete } = read;
  for (const entry of read.entries) {
    const row = rowOf(entry.text);
    if (row !== undefined && row.rowId === entry.name && row.generation === generation) {
      rows.push(row);
    } else {
      isComplete = false;
    }
  }
  return { rows, isComplete };
}

/** The one row a folder records under `rowId`; nothing when it records none, or none that reads as the folder's. */
function rowIn(folder: Pick<KeptFolder, "dir" | "generation">, rowId: string): CarriedRowRecord | undefined {
  const read = readRowSync(folder.dir, rowId);
  if (read.kind !== "record") {
    return undefined;
  }
  const row = rowOf(read.text);
  if (row?.rowId !== rowId || row.generation !== folder.generation) {
    return undefined;
  }
  return row;
}

/**
 * Keeps a folder whose lease is in hand, and lists its rows as running: Desktop was last told they were, and a list
 * written before the next `agy` opens must not be without them. A row leaves that list only when it is ended.
 */
function keep(
  runtime: Runtime,
  dir: string,
  held: { readonly owner: FolderOwner; readonly isUnproven: boolean; describe(rowId: string): string },
): void {
  const { options } = runtime;
  const { owner } = held;
  for (const row of rowsIn(dir, owner.generation).rows) {
    rememberNames(runtime, row);
    const taskId = row.rowId;
    if (!runtime.listed.has(taskId)) {
      runtime.listed.set(taskId, { taskId, taskType: "local_bash", description: held.describe(taskId) });
    }
  }
  runtime.kept.set(dir, {
    dir,
    isUnproven: held.isUnproven,
    generation: owner.generation,
    origin: owner.origin,
    launches: witnessLaunchesOf({
      witnessDir: dir,
      facts: (): ProcessFacts | undefined => options.facts(),
      origin: owner.origin,
      host: options.host,
      ownForm: options.ownForm,
      log: (line: string): void => options.log(line),
    }),
  });
}

/**
 * Every folder under the recovery roots that this translator does not hold, and whether they are all of them: a root
 * that could not be listed leaves them unknown.
 */
function unheldDirsOf(runtime: Runtime): WitnessDirs {
  const dirs: string[] = [];
  let isComplete = true;
  for (const place of runtime.roots.filter((root) => root.isCarried)) {
    const listed = listLaunchWitnessDirsSync(place.root);
    isComplete &&= listed.isComplete;
    dirs.push(...listed.dirs.filter((dir) => !runtime.leases.has(dir)));
  }
  return { dirs, isComplete };
}

export type { KeptFolder, LostRow, OwnerRead, RowsRead, Runtime, RuntimeFoldersOptions, WitnessRoot };
export {
  beginFolder,
  discardFolder,
  factsOf,
  keep,
  ownerIn,
  rememberNames,
  rowIn,
  rowsIn,
  unheldDirsOf,
  witnessRootsOf,
};
