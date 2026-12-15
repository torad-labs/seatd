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
import { type AskedSession, mayAdopt, maySweep } from "./acp-carried-launches.policy.ts";
import { type FolderOwner, ownerTextOf } from "./acp-carried-records.policy.ts";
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
 * Taking over and sweeping are bounded: the folders of each recovery root are listed once, at start, up to a bound,
 * and at most `FOLDERS_SWEPT` of those nobody holds are swept, beginning each time at another, over at most
 * `LAUNCHES_SWEPT` recorded launches. A folder is swept only when every command it records is verified gone and its
 * records were read whole: a record that could not be read, or one past a bound, keeps the folder. Folders that are
 * nobody's to sweep are never among the ones counted, so they keep no other from being looked at.
 */

/** The most folders one start sweeps. */
const FOLDERS_SWEPT = 64;
/** The most recorded launches one start asks the host about, over all the folders it sweeps. */
const LAUNCHES_SWEPT = 4096;

/** A connection closed: its folder is kept while it records a row, and removed whole otherwise. */
function retireFolder(runtime: Runtime, dir: string): void {
  if (!runtime.leases.has(dir)) {
    // Made without a lease, so nobody may take it over: it goes with its connection.
    removeLaunchWitnessDirSync(dir);
    return;
  }
  const read = ownerIn(runtime, dir);
  if (read === undefined) {
    discardFolder(runtime, dir);
    return;
  }
  const rows = rowsIn(dir, read.owner.generation);
  if (rows.isComplete && rows.rows.length === 0) {
    discardFolder(runtime, dir);
    return;
  }
  retireLaunchWitnessDirSync(dir);
  keep(runtime, dir, read.owner);
}

/** Keeps a folder whose lease is in hand as this translator's own, of the session it runs. */
function adopt(
  runtime: Runtime,
  dir: string,
  held: { readonly lease: HeldPathLease; readonly owner: FolderOwner },
): void {
  const { owner } = held;
  writeOwnerSync(dir, ownerTextOf({ ...owner, session: runtime.options.session }));
  retireLaunchWitnessDirSync(dir);
  runtime.leases.set(dir, held.lease);
  keep(runtime, dir, owner);
  const { rows } = rowsIn(dir, owner.generation);
  runtime.options.log(
    `seatd-pipe: took over the commands of connection ${owner.generation} (${rows.length} row(s))`,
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
      ...rows.rows.map((row) => launchIn({ dir: folder.dir, ...rows }, row)),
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
    const launches = launchesIn(runtime, { dir, owner: read.owner }, pass);
    if (launches === undefined) {
      return;
    }
    const { origin } = read.owner;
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
  // A folder with no owner record this build reads is another build's, or nobody's: it is never taken or removed.
  const unheld = unheldDirsOf(runtime).filter((dir) => takeOrLeave(runtime, dir, asked));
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
  runtime.leases.clear();
  for (const lease of leases) {
    lease.release();
  }
}

export { releaseFolders, retireFolder, takeOverFolders };
