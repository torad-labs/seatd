import type { HeldPathLease } from "@seatd/host/path-lease.port";
import {
  readLaunchesSync,
  retireLaunchWitnessDirSync,
  writeOwnerSync,
} from "../adapters/host-files/launch-carry-files.adapter.ts";
import { removeLaunchWitnessDirSync } from "../adapters/host-files/launch-witness-files.adapter.ts";
import { classOf, launchIn } from "./acp-carried-class.adapter.ts";
import {
  discardFolder,
  keep,
  type OwnerRead,
  ownerIn,
  type Runtime,
  rowsIn,
  unheldDirsOf,
} from "./acp-carried-folders.adapter.ts";
import {
  type AskedSession,
  carriedLabelOf,
  isRecordedHere,
  mayAdopt,
  maySweep,
  originScopeOf,
} from "./acp-carried-launches.policy.ts";
import { type FolderOwner, ownerTextOf } from "./acp-carried-records.policy.ts";
import { loseUnkept } from "./acp-carried-unkept.adapter.ts";
import { type GroupReads, groupReadsOfOnePass } from "./acp-command-group.adapter.ts";
import { describeError } from "./acp-error.policy.ts";
import { type LaunchIdentity, launchIdentityOf } from "./acp-launch-identity.policy.ts";

/*
 * How a runtime folder changes hands (`acp-carried-launches.policy.ts`): kept by its own translator when its
 * connection closes, taken over by a later translator of the same session, let go when the translator exits, and
 * swept when nobody holds it and nothing runs from it.
 *
 * A folder changes hands only under its lease (`acp-carried-folders.adapter.ts`). A translator that would take a
 * folder over or sweep it takes the lease first, which it is refused while any process holds it, and then reads the
 * folder's owner record again: what it decides, it decides on what the folder says with the lease in hand. A folder
 * whose owner record is not there, is not whole or is another build's is left exactly as it is, by everybody. The
 * owner record is changed by rename alone, so it is whole or the one before. Letting a folder go is giving its lease
 * back, which the host also does for a translator that dies.
 *
 * Taking over looks at every folder under the recovery roots, once, at start: which folder is this session's is never
 * decided by a sample. Sweeping is what is bounded: at most `FOLDERS_SWEPT` of the folders nobody holds are swept,
 * beginning each time at another, over at most `LAUNCHES_SWEPT` recorded launches. A folder is swept only when every command it records is verified gone and its
 * records were read whole: a record that could not be read, or one past a bound, keeps the folder. And it is swept
 * only when its launches are proven to be this machine's (`isRecordedHere`): one that may be another machine's is
 * kept though it records nothing, since whoever holds it may run where this host cannot see its lease. Folders that
 * are nobody's to sweep are never among the ones counted, so they keep no other from being looked at.
 */

/** The most folders one start sweeps. */
const FOLDERS_SWEPT = 64;
/** The most recorded launches one start asks the host about, over all the folders it sweeps. */
const LAUNCHES_SWEPT = 4096;

/** What a row of a folder this translator made itself says: what it was shown as, or the label of one never known. */
function ownWordsOf(runtime: Runtime): (rowId: string) => string {
  return (rowId: string): string => runtime.descriptions.get(rowId) ?? carriedLabelOf(rowId);
}

/**
 * A connection closed. Its folder is removed whole only when it is known to record no row: made with no lease, so
 * that it could never outlive its connection, or read whole under its lease and found to record none, with no row of
 * its connection lost. Otherwise it is kept, with what only a running connection needs withdrawn. A folder whose
 * owner record cannot be read now is kept by what this translator wrote of it when it made it, and as unproven:
 * nothing of it is removed, and its rows are shown as of a state not known.
 *
 * The rows the connection still showed and its folder did not record are lost (`acp-carried-unkept.adapter.ts`):
 * they are shown as of a state not known whatever becomes of the folder, so that no row goes with its folder unsaid.
 */
function retireFolder(runtime: Runtime, dir: string): void {
  const lost = loseUnkept(runtime, dir);
  if (!runtime.leases.has(dir)) {
    // Made without a lease, so nobody may take it over: it goes with its connection.
    removeLaunchWitnessDirSync(dir);
    return;
  }
  const read = ownerIn(runtime, dir);
  const owner = read?.owner ?? runtime.made.get(dir);
  if (owner === undefined) {
    // Nothing says what the folder is of. It is left as it is, for whoever can read it, and its lease given back.
    runtime.options.log(
      "seatd-pipe: a runtime folder's owner could not be read; the folder is left as it is",
    );
    runtime.leases.get(dir)?.release();
    runtime.leases.delete(dir);
    return;
  }
  const rows = rowsIn(dir, owner.generation);
  if (rows.isComplete && rows.rows.length === 0 && lost === 0) {
    discardFolder(runtime, dir);
    return;
  }
  const isUnproven = read === undefined;
  if (isUnproven) {
    runtime.options.log(
      `seatd-pipe: a runtime folder's owner could not be read; its ${rows.rows.length} row(s) are kept as unresolved`,
    );
  }
  retireLaunchWitnessDirSync(dir);
  keep(runtime, dir, { owner, isUnproven, describe: ownWordsOf(runtime) });
}

/**
 * Keeps a folder whose lease is in hand as this translator's own, of the session it runs. What the folder records
 * is read first: its owner record names this session only once its rows were read whole under the lease. A folder
 * whose rows could not all be read is held as unproven, its owner record left as it was.
 */
function adopt(
  runtime: Runtime,
  dir: string,
  held: { readonly lease: HeldPathLease; readonly owner: FolderOwner },
): void {
  const { owner } = held;
  const rows = rowsIn(dir, owner.generation);
  const isUnproven = !rows.isComplete;
  if (!isUnproven) {
    writeOwnerSync(dir, ownerTextOf({ ...owner, session: runtime.options.session }));
  }
  retireLaunchWitnessDirSync(dir);
  runtime.leases.set(dir, held.lease);
  keep(runtime, dir, { owner, isUnproven, describe: carriedLabelOf });
  let how = "";
  if (isUnproven) {
    how = ", not all of them read: kept as unresolved";
  }
  runtime.options.log(
    `seatd-pipe: took over the commands of connection ${owner.generation} (${rows.rows.length} row(s)${how})`,
  );
}

/** What one start's sweep shares over its folders: the host's reads, and how many launches it may still ask of. */
interface SweepPass {
  readonly reads: GroupReads;
  launchesLeft: number;
}

/**
 * Every launch a folder records, for a row or for none; nothing when its records could not all be read, or are more
 * than this pass may still ask the host about.
 */
function launchesIn(
  runtime: Runtime,
  folder: { readonly dir: string; readonly owner: FolderOwner },
  pass: SweepPass,
): readonly (LaunchIdentity | undefined)[] | undefined {
  const rows = rowsIn(folder.dir, folder.owner.generation);
  const launches = readLaunchesSync(folder.dir);
  const asked = rows.rows.length + launches.entries.length;
  if (!(rows.isComplete && launches.isComplete) || asked > pass.launchesLeft) {
    return undefined;
  }
  pass.launchesLeft -= asked;
  try {
    return [
      ...rows.rows.map((row) =>
        launchIn({ dir: folder.dir, ...rows, log: (line: string): void => runtime.options.log(line) }, row),
      ),
      ...launches.entries.map((entry) => launchIdentityOf(entry.text)),
    ];
  } catch (error: unknown) {
    runtime.options.log(
      `seatd-pipe: a runtime folder's launches could not be read (${describeError(error)})`,
    );
    return undefined;
  }
}

/** Removes a folder nobody holds and nothing runs from, with its lease in hand and its records read under it. */
async function sweep(runtime: Runtime, dir: string, pass: SweepPass): Promise<void> {
  const taken = runtime.options.lease?.take(dir);
  if (taken?.ok !== true) {
    return;
  }
  const lease = taken.value;
  try {
    const read = ownerIn(runtime, dir);
    if (read === undefined) {
      return;
    }
    const { origin } = read.owner;
    if (!isRecordedHere(originScopeOf(origin, runtime.options.host))) {
      return;
    }
    const launches = launchesIn(runtime, { dir, owner: read.owner }, pass);
    if (launches === undefined) {
      return;
    }
    const commands = await Promise.all(
      launches.map((launch) => classOf(runtime, origin, { launch, reads: pass.reads })),
    );
    if (maySweep(commands)) {
      removeLaunchWitnessDirSync(dir);
      lease.retire();
    }
  } finally {
    lease.release();
  }
}

/** At most `FOLDERS_SWEPT` of the folders nobody holds, beginning at another of them each start. */
function sweptOf<Folder>(unheld: readonly Folder[]): readonly Folder[] {
  if (unheld.length <= FOLDERS_SWEPT) {
    return unheld;
  }
  const first = Math.floor(Math.random() * unheld.length);
  return [...unheld.slice(first), ...unheld.slice(0, first)].slice(0, FOLDERS_SWEPT);
}

/**
 * Looks at one folder this translator does not hold, with its lease in hand: taken over when it is of `asked`'s
 * session, and otherwise let go again. True when the folder is one a sweep may look at: nobody holds it, and its
 * owner record is this build's.
 */
function takeOrLeave(runtime: Runtime, dir: string, asked: AskedSession): boolean {
  const { options } = runtime;
  const taken = options.lease?.take(dir);
  if (taken?.ok !== true) {
    return false;
  }
  const lease = taken.value;
  let read: OwnerRead | undefined;
  try {
    read = ownerIn(runtime, dir);
    if (read !== undefined && mayAdopt(read.owner, { ...asked, pidDomain: options.host.pidDomain })) {
      adopt(runtime, dir, { lease, owner: read.owner });
      return false;
    }
  } catch (error: unknown) {
    options.log(`seatd-pipe: a runtime folder could not be taken over (${describeError(error)})`);
  }
  if (runtime.leases.get(dir) !== lease) {
    lease.release();
  }
  return read !== undefined;
}

function takeOverFolders(runtime: Runtime, asked: AskedSession): { readonly swept: Promise<void> } {
  const { options } = runtime;
  const found = unheldDirsOf(runtime);
  if (!found.isComplete) {
    options.log(
      "seatd-pipe: the runtime folders could not all be listed; what an earlier session left may be missed",
    );
  }
  // A folder with no owner record this build reads is another build's, or nobody's: it is never taken or removed.
  const unheld = found.dirs.filter((dir) => takeOrLeave(runtime, dir, asked));
  const pass: SweepPass = { reads: groupReadsOfOnePass(), launchesLeft: LAUNCHES_SWEPT };
  const left = sweptOf(unheld).map((dir) => sweep(runtime, dir, pass));
  // The session does not wait on what nobody uses, and a folder not swept now is looked at next start.
  const swept = Promise.all(left).then(
    (): void => undefined,
    (error: unknown): void => {
      options.log(`seatd-pipe: a runtime folder could not be swept (${describeError(error)})`);
    },
  );
  return { swept };
}

/** Lets go of every folder this translator holds, for a process that is exiting: nothing of them is used after. */
function releaseFolders(runtime: Runtime): void {
  const leases = [...runtime.leases.values()];
  for (const kept of runtime.kept.values()) {
    kept.launches.close();
  }
  runtime.kept.clear();
  runtime.made.clear();
  runtime.unkept.clear();
  runtime.lost.clear();
  runtime.leases.clear();
  for (const lease of leases) {
    lease.release();
  }
}

export { releaseFolders, retireFolder, takeOverFolders };
