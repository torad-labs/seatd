import type { HeldPathLease, PathLease } from "@seatd/host/path-lease.port";
import type { ProcessFacts } from "@seatd/host/process-facts.port";
import {
  ensureRecoveryRootSync,
  listLaunchWitnessDirsSync,
  readOwnerSync,
  readRowSync,
  readRowsSync,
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

/** The most folders looked at under one recovery root: what bounds every search of them. */
const FOLDERS_LISTED = 1024;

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
  readonly kept: Map<string, KeptFolder>;
  readonly descriptions: Map<string, string>;
  /** The carried rows Desktop is shown now, by row. */
  readonly listed: Map<string, ActiveTaskSummary>;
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
  return ownerTextOf({ generation, origin: options.host, session: options.session });
}

/** Removes a folder this translator holds, with everything it keeps of it, and gives its lease back for good. */
function discardFolder(runtime: Runtime, dir: string): void {
  runtime.kept.get(dir)?.launches.close();
  runtime.kept.delete(dir);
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

function keep(runtime: Runtime, dir: string, owner: FolderOwner): void {
  const { options } = runtime;
  runtime.kept.set(dir, {
    dir,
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

/** The folders under the recovery roots that this translator does not hold. */
function unheldDirsOf(runtime: Runtime): readonly string[] {
  const dirs: string[] = [];
  for (const place of runtime.roots.filter((root) => root.isCarried)) {
    for (const dir of listLaunchWitnessDirsSync(place.root, FOLDERS_LISTED)) {
      if (!runtime.leases.has(dir)) {
        dirs.push(dir);
      }
    }
  }
  return dirs;
}

export type { KeptFolder, OwnerRead, RowsRead, Runtime, RuntimeFoldersOptions, WitnessRoot };
export { beginFolder, discardFolder, factsOf, keep, ownerIn, rowIn, rowsIn, unheldDirsOf, witnessRootsOf };
