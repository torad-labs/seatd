import {
  claimSync,
  readOwnerSync,
  retireLaunchWitnessDirSync,
  unclaimSync,
  writeOwnerSync,
} from "../adapters/host-files/launch-carry-files.adapter.ts";
import { removeLaunchWitnessDirSync } from "../adapters/host-files/launch-witness-files.adapter.ts";
import {
  askerOf,
  classIn,
  identityReadOf,
  isMine,
  keep,
  type OwnerRead,
  ownerIn,
  type Runtime,
  rowsIn,
  unheldDirsOf,
} from "./acp-carried-folders.adapter.ts";
import {
  type AskedSession,
  holderStateOf,
  isLetGo,
  mayAdopt,
  maySweep,
} from "./acp-carried-launches.policy.ts";
import { ownerTextOf } from "./acp-carried-records.policy.ts";
import { describeError } from "./acp-error.policy.ts";

/*
 * How a runtime folder changes hands (`acp-carried-launches.policy.ts`): kept by its own translator when its
 * connection closes, taken over by a later translator of the same session, let go when the translator exits, and
 * swept when nobody holds it and nothing runs from it.
 *
 * A folder changes hands only under its claim, a file made by exclusive creation that one translator alone can make:
 * with it held, the folder's owner record is read again and must still be the text that was decided on. A claim is
 * never broken. One left by a translator that died holding it keeps the folder from every other translator: its
 * commands run on and are refused a Stop here, saying who holds them, and nothing is ever signalled on a guess.
 *
 * Taking over and sweeping are bounded: the folders of each runtime folder are listed once, at start, up to a bound,
 * and at most `FOLDERS_SWEPT` of them are swept, beginning each time at another, so that folders that cannot be swept
 * never keep the others from being looked at. A folder is swept only when nobody holds it and every command it
 * records is verified gone.
 */

/** The most folders one start sweeps. */
const FOLDERS_SWEPT = 64;

function retireFolder(runtime: Runtime, dir: string): void {
  const read = ownerIn(runtime, dir);
  if (read !== undefined && !isMine(runtime, read.owner)) {
    return;
  }
  if (read === undefined || rowsIn(runtime, dir, read.owner.generation).length === 0) {
    removeLaunchWitnessDirSync(dir);
    return;
  }
  retireLaunchWitnessDirSync(dir);
  keep(runtime, dir, read.owner);
}

/** This translator as the folder's next holder, as its owner record and its claim say it; none when it is unknown. */
function mineOf(runtime: Runtime, read: OwnerRead): string | undefined {
  const { holder, options } = runtime;
  if (holder === undefined) {
    return undefined;
  }
  return ownerTextOf({ ...read.owner, holder, session: options.session, isReleased: false });
}

/**
 * Does `change` with the folder's claim held and its owner record still as it was read; nothing when another
 * translator holds the claim, or has changed the record since.
 */
function underClaim(
  runtime: Runtime,
  held: { readonly dir: string; readonly read: OwnerRead },
  change: () => void,
): void {
  const { dir, read } = held;
  const mine = mineOf(runtime, read);
  if (mine === undefined || !claimSync(dir, mine)) {
    return;
  }
  try {
    if (readOwnerSync(dir) === read.text) {
      change();
    }
  } finally {
    unclaimSync(dir);
  }
}

/** Takes the folder over: claimed, its owner still as it was read, then this translator written as its holder. */
function adopt(runtime: Runtime, dir: string, read: OwnerRead): void {
  const mine = mineOf(runtime, read);
  if (mine === undefined) {
    return;
  }
  underClaim(runtime, { dir, read }, (): void => {
    writeOwnerSync(dir, mine);
    retireLaunchWitnessDirSync(dir);
    keep(runtime, dir, read.owner);
    const rows = rowsIn(runtime, dir, read.owner.generation).length;
    runtime.options.log(
      `seatd-pipe: took over the commands of connection ${read.owner.generation} (${rows} row(s))`,
    );
  });
}

/** Removes a folder nobody holds and nothing runs from, when its owner is still as it was read. */
async function sweep(runtime: Runtime, dir: string, read: OwnerRead): Promise<void> {
  const state = holderStateOf(read.owner.holder, askerOf(runtime), identityReadOf(runtime));
  const rows = rowsIn(runtime, dir, read.owner.generation);
  const folder = { dir, origin: read.owner.origin };
  const classes = await Promise.all(rows.map((row) => classIn(runtime, folder, row)));
  if (maySweep(read.owner, state, classes)) {
    // The claim goes with the folder.
    underClaim(runtime, { dir, read }, (): void => removeLaunchWitnessDirSync(dir));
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

function takeOverFolders(runtime: Runtime, asked: AskedSession): { readonly swept: Promise<void> } {
  const { options } = runtime;
  const unheld: { readonly dir: string; readonly read: OwnerRead }[] = [];
  for (const dir of unheldDirsOf(runtime)) {
    // A folder with no owner record this build reads is another build's, or nobody's: it is never taken or removed.
    const read = ownerIn(runtime, dir);
    if (read !== undefined && !isMine(runtime, read.owner)) {
      const state = holderStateOf(read.owner.holder, askerOf(runtime), identityReadOf(runtime));
      if (mayAdopt(read.owner, state, { ...asked, pidDomain: options.host.pidDomain })) {
        try {
          adopt(runtime, dir, read);
        } catch (error: unknown) {
          options.log(`seatd-pipe: a runtime folder could not be taken over (${describeError(error)})`);
        }
      } else if (isLetGo(read.owner, state)) {
        unheld.push({ dir, read });
      }
    }
  }
  const left = sweptOf(unheld).map((folder) => sweep(runtime, folder.dir, folder.read));
  // The session does not wait on what nobody uses, and a folder not swept now is looked at next start.
  const swept = Promise.all(left).then(
    (): void => undefined,
    (error: unknown): void => {
      options.log(`seatd-pipe: a runtime folder could not be swept (${describeError(error)})`);
    },
  );
  return { swept };
}

function releaseFolders(runtime: Runtime): void {
  for (const kept of [...runtime.kept.values()]) {
    kept.launches.close();
    try {
      const read = ownerIn(runtime, kept.dir);
      if (read !== undefined && isMine(runtime, read.owner)) {
        writeOwnerSync(kept.dir, ownerTextOf({ ...read.owner, isReleased: true }));
      }
    } catch (error: unknown) {
      runtime.options.log(`seatd-pipe: a runtime folder could not be let go (${describeError(error)})`);
    }
  }
  runtime.kept.clear();
}

export { releaseFolders, retireFolder, takeOverFolders };
