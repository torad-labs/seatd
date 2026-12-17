import type { HeldPathLease, PathLease } from "@seatd/host/path-lease.port";
import type { ProcessFacts } from "@seatd/host/process-facts.port";
import {
  ensureRecoveryRootSync,
  listWitnessCandidatesSync,
  recoveryRootOf,
  type WitnessCandidates,
} from "../adapters/host-files/launch-carry-files.adapter.ts";
import { removeLaunchWitnessDirSync } from "../adapters/host-files/launch-witness-files.adapter.ts";
import {
  type CarriedRowRecord,
  type FolderOrigin,
  type FolderOwner,
  type FolderSession,
  ownerTextOf,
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
 * Every read of a folder answers one of three things: what is there, that nothing is there, or that it is not known
 * (`acp-carried-reads.adapter.ts`). A record that could not be read, one that reads as no record of its folder and a
 * listing that could not be made are each not known, and never nothing. Only what is there lets anything be done
 * through it, and only what is known not to be there lets anything be removed or called gone or absent.
 *
 * What a translator holds of a folder is what it knows the folder to record, kept in memory (`KeptFolder.members`):
 * the rows it last showed on the folder's connection, or the rows it read when it took the folder over. A read that
 * fails never takes a row out of that. It makes the folder unproven instead, and what was once found unproven or
 * disputed stays so for as long as the translator runs: a later reading that finds nothing wrong proves nothing of
 * what an earlier one could not read.
 *
 * What the host says of a recorded command is `acp-carried-class.adapter.ts`.
 */

/** The most a start's sweep looks at: folders nobody holds, and the records it reads over all of them. */
interface SweepBounds {
  readonly folders: number;
  readonly reads: number;
}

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
  /** What one start's sweep is bounded by; the build's own bounds unless given. */
  readonly sweep?: SweepBounds | undefined;
  log(line: string): void;
}

/** A folder this translator holds that no live connection uses. */
interface KeptFolder {
  readonly dir: string;
  /**
   * The folder's owner record as this translator last wrote it, whole: when it made the folder, or when it took the
   * folder over and wrote its own session on it. It is what the record is held to before anything is removed from
   * the folder or signalled through it (`acp-carried-owner.policy.ts`). For a folder taken over unproven, whose
   * record was left as it was found, it is the record that was read then.
   */
  readonly owner: FolderOwner;
  readonly generation: string;
  /** Where the folder's launches were recorded, as its owner record has said since it was made. */
  readonly origin: FolderOrigin;
  readonly launches: WitnessLaunches;
  /**
   * What the folder records is not known whole: a record of it could not be read, reads as no record of the folder,
   * is gone though nobody ended its row, or is not what this translator knew it to be. What the folder records is then
   * kept and shown as of a state not known, and nothing is done through it or removed from it. Once said it is never
   * unsaid while this translator runs.
   */
  isUnproven: boolean;
  /**
   * The rows this translator knows the folder to record, by row: as each was recorded when its connection closed, or
   * as it read when the folder was taken over. A row leaves only when its end was told and its record removed.
   */
  readonly members: Map<string, CarriedRowRecord>;
  /**
   * The launches that rows of more than one name have laid claim to (`acp-carried-claims.adapter.ts`): nobody's, for
   * as long as this translator runs, whichever of those rows is still recorded.
   */
  readonly disputed: Set<string>;
}

/** Where a witness's folder is made: a root, and whether folders under it may outlive their connection. */
interface WitnessRoot {
  readonly root: string;
  /** The root is this user's own recovery root, which later translators list. */
  readonly isCarried: boolean;
  /**
   * Where folders that outlived their connection are looked for under this runtime folder: this user's recovery root,
   * whether or not it could be had at start. One that is not a private folder of this user is asked again each time,
   * and says each time that what is under it is not known.
   */
  readonly lookup: string | undefined;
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
  /**
   * The rows each open connection shows now, recorded or not, by its folder (or its own name, with none) and by row:
   * what the connection's rows are carried from when it closes, before anything is read of its folder.
   */
  readonly shown: Map<string, Map<string, CarriedRowRecord>>;
  /** Of those, the rows that nothing records, the same way. */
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
  /**
   * The row ids that more than one folder held has laid claim to, by a row it records or by a record under that id
   * that could not be read. Such a row is nobody's for as long as this translator runs, whatever is read later.
   */
  readonly disputed: Set<string>;
  /** The take-overs begun (`acp-carried-takeover.adapter.ts`), one after another: settles when the last has ended. */
  taking: Promise<void>;
  /** How many take-overs have not ended: while one has not, a row no folder held records may be in one not yet looked at. */
  takingNow: number;
  /**
   * How many times every folder was let go (`releaseFolders`): a take-over or a sweep begun before the last of them
   * takes, keeps and removes nothing more.
   */
  epoch: number;
}

/** A row that outlived its connection with no record of it that could be verified. */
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
    const lookup = recoveryRootOf(base);
    const root = ensureRecoveryRootSync(base);
    if (root === undefined) {
      return { root: base, isCarried: false, lookup };
    }
    return { root, isCarried: true, lookup };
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

/** Says, once for each folder, that what the folder records is not known whole, and why. */
function markUnproven(runtime: Runtime, kept: KeptFolder, why: string): void {
  if (!kept.isUnproven) {
    kept.isUnproven = true;
    runtime.options.log(
      `seatd-pipe: a runtime folder's records are not known whole (${why}); its rows are kept as unresolved`,
    );
  }
}

/**
 * Keeps a folder whose lease is in hand, with the rows known to be recorded in it, and lists those rows as running:
 * Desktop was last told they were, and a list written before the next `agy` opens must not be without them. A row
 * leaves that list only when it is ended. `held.owner` is the folder's owner record as it stands written now, which
 * the folder is held to from here on.
 */
function keep(
  runtime: Runtime,
  dir: string,
  held: {
    readonly owner: FolderOwner;
    readonly isUnproven: boolean;
    readonly rows: readonly CarriedRowRecord[];
    describe(rowId: string): string;
  },
): void {
  const { options } = runtime;
  const { owner } = held;
  const members = new Map<string, CarriedRowRecord>();
  for (const row of held.rows) {
    members.set(row.rowId, row);
    rememberNames(runtime, row);
    const taskId = row.rowId;
    if (!runtime.listed.has(taskId)) {
      runtime.listed.set(taskId, { taskId, taskType: "local_bash", description: held.describe(taskId) });
    }
  }
  runtime.kept.set(dir, {
    dir,
    isUnproven: held.isUnproven,
    members,
    disputed: new Set(),
    owner,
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
 * Every name under the recovery roots that a folder this translator does not hold may have, and whether the roots
 * could all be listed: one that could not leaves what is under it unknown. Nothing is looked at here but the names.
 */
function candidatesOf(runtime: Runtime): WitnessCandidates {
  const dirs: string[] = [];
  let isComplete = true;
  for (const place of runtime.roots) {
    if (place.lookup !== undefined) {
      const listed = listWitnessCandidatesSync(place.lookup);
      isComplete &&= listed.isComplete;
      dirs.push(...listed.dirs.filter((dir) => !runtime.leases.has(dir)));
    }
  }
  return { dirs, isComplete };
}

export type { KeptFolder, LostRow, Runtime, RuntimeFoldersOptions, SweepBounds, WitnessRoot };
export {
  beginFolder,
  candidatesOf,
  discardFolder,
  factsOf,
  keep,
  markUnproven,
  rememberNames,
  witnessRootsOf,
};
