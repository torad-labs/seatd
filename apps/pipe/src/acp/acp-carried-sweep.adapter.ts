import {
  listLaunchTokensSync,
  listRowIdsSync,
  readLaunchSync,
} from "../adapters/host-files/launch-carry-files.adapter.ts";
import { settleOwnerSync } from "../adapters/host-files/launch-owner-files.adapter.ts";
import { removeEndedLaunchDirSync } from "../adapters/host-files/launch-witness-files.adapter.ts";
import { classOf, sweptLaunchIn } from "./acp-carried-class.adapter.ts";
import type { Runtime, SweepBounds } from "./acp-carried-folders.adapter.ts";
import { isRecordedHere, maySweep, originScopeOf } from "./acp-carried-launches.policy.ts";
import { isEveryFieldNamed } from "./acp-carried-names.policy.ts";
import { isOwnerAsWritten } from "./acp-carried-owner.policy.ts";
import { ownerIn, rowIn, rowOfRead } from "./acp-carried-reads.adapter.ts";
import { type FolderOrigin, type FolderOwner, rowTextOf } from "./acp-carried-records.policy.ts";
import { eachBatch, nextTurn } from "./acp-carried-turns.adapter.ts";
import { type GroupReads, groupReadsOfOnePass } from "./acp-command-group.adapter.ts";
import { describeError } from "./acp-error.policy.ts";
import { type LaunchIdentity, launchIdentityOf } from "./acp-launch-identity.policy.ts";

/*
 * How the runtime folders that nobody holds and nothing runs from are removed (`acp-carried-takeover.adapter.ts`).
 *
 * Sweeping is what is bounded: at most `SWEEP.folders` of the folders nobody holds are swept at one start, one after
 * another in the order of their names, beginning each time at another, over at most `SWEEP.reads` records in all.
 * What a folder records is counted by name before any of it is read, and the count is taken from what the start has
 * left: a folder with more is not read at all, and costs the start nothing. A folder is swept only with its lease in
 * hand, when every command it records is verified gone and its records were read whole: a record that could not be
 * read, or one past a bound, keeps the folder. And it is swept only when its launches are proven to be this machine's
 * (`isRecordedHere`): one that may be another machine's is kept though it records nothing, since whoever holds it may
 * run where this host cannot see its lease.
 *
 * A folder is read, and its commands asked after, over more than one turn; a lease keeps other translators out, not
 * everything else. So the proof is made again in the very turn that removes (`isAsRead`): the owner record reads as
 * the one the sweep began on, in every field, and the folder records what was read and nothing else, each record as
 * it read then. Anything else keeps the folder, whatever was proven of it a moment before.
 */

/** The most one start sweeps: folders, and the records it reads of them all (row records and launch records). */
const SWEEP: SweepBounds = { folders: 64, reads: 4096 };

/** What one start's sweep shares over its folders: the host's reads, and how many records it may still read. */
interface SweepPass {
  readonly reads: GroupReads;
  readsLeft: number;
}

/** What a folder recorded when it was read: each record as it read then, by where it lies in the folder. */
type Records = Map<string, string>;

/** Every launch a folder records, and the records they were read from. */
interface FolderLaunches {
  readonly launches: readonly (LaunchIdentity | undefined)[];
  /** The tokens of the launches read, each of which the sweep verifies ended before it removes the folder. */
  readonly tokens: readonly string[];
  readonly records: Records;
}

/**
 * Whether the folder is, now, what a sweep read of it: its owner record the one read then, in every field, and its
 * rows and launches the very records read then, none more, none fewer and none saying anything else. Asked whole in
 * one turn, for a caller that removes the folder before anything else happens.
 */
function isAsRead(
  runtime: Runtime,
  folder: { readonly dir: string; readonly owner: FolderOwner },
  read: Records,
): boolean {
  const { dir, owner } = folder;
  if (!isOwnerAsWritten(ownerIn(dir, runtime.options), owner)) {
    return false;
  }
  const rowIds = listRowIdsSync(dir);
  const tokens = listLaunchTokensSync(dir, read.size);
  if (!(rowIds.isComplete && tokens.isComplete) || rowIds.names.length + tokens.names.length !== read.size) {
    return false;
  }
  const areRowsAsRead = rowIds.names.every((rowId) => {
    const row = rowOfRead(rowIn({ dir, generation: owner.generation }, rowId));
    return row !== undefined && read.get(`rows/${rowId}`) === rowTextOf(row);
  });
  return (
    areRowsAsRead &&
    tokens.names.every((token) => {
      const launch = readLaunchSync(dir, token);
      return launch.kind === "record" && read.get(`launches/${token}`) === launch.text;
    })
  );
}

/**
 * Every launch a folder records, for a row or for none; nothing when its records are not known whole, or are more
 * than this pass may still read. The records are counted by name before any is read, and the count is taken from what
 * the pass has left then: a folder is read whole or not at all, and one that is not read costs the pass nothing.
 */
async function launchesIn(
  runtime: Runtime,
  folder: { readonly dir: string; readonly owner: FolderOwner },
  pass: SweepPass,
): Promise<FolderLaunches | undefined> {
  const { dir } = folder;
  const records: Records = new Map();
  const rowIds = listRowIdsSync(dir);
  const tokens = listLaunchTokensSync(dir, pass.readsLeft);
  const asked = rowIds.names.length + tokens.names.length;
  if (!(rowIds.isComplete && tokens.isComplete) || asked > pass.readsLeft) {
    return undefined;
  }
  pass.readsLeft -= asked;
  const launches: (LaunchIdentity | undefined)[] = [];
  let isWhole = true;
  try {
    await eachBatch(rowIds.names, (batch): boolean => {
      for (const rowId of batch) {
        const row = rowOfRead(rowIn({ dir, generation: folder.owner.generation }, rowId));
        if (row === undefined) {
          isWhole = false;
        } else {
          records.set(`rows/${rowId}`, rowTextOf(row));
          launches.push(sweptLaunchIn(dir, row));
        }
      }
      return isWhole;
    });
    await eachBatch(tokens.names, (batch): boolean => {
      for (const token of batch) {
        const read = readLaunchSync(dir, token);
        if (read.kind === "record") {
          records.set(`launches/${token}`, read.text);
          launches.push(launchIdentityOf(read.text));
        } else {
          isWhole = false;
        }
      }
      return isWhole;
    });
  } catch (error: unknown) {
    runtime.options.log(
      `seatd-pipe: a runtime folder's launches could not be read (${describeError(error)})`,
    );
    return undefined;
  }
  if (!isWhole) {
    return undefined;
  }
  return { launches, tokens: tokens.names, records };
}

/** Whether every one of `launches` is verified gone, asked a bounded batch at a time and no further than the first that is not. */
async function areAllGone(
  runtime: Runtime,
  origin: FolderOrigin,
  asked: { readonly launches: readonly (LaunchIdentity | undefined)[]; readonly reads: GroupReads },
): Promise<boolean> {
  let isGone = true;
  await eachBatch(asked.launches, async (batch): Promise<boolean> => {
    const commands = await Promise.all(
      batch.map((launch) => classOf(runtime, origin, { launch, reads: asked.reads })),
    );
    isGone = maySweep(commands);
    return isGone;
  });
  return isGone;
}

/**
 * Removes a folder nobody holds and nothing runs from, with its lease in hand and its records read under it, once it
 * is proven again, in the turn that removes it, to be what was read (`isAsRead`).
 */
async function sweep(runtime: Runtime, dir: string, pass: SweepPass): Promise<void> {
  if (pass.readsLeft <= 0) {
    // The start has read all it may: the folder is looked at by another.
    return;
  }
  const taken = runtime.options.lease?.take(dir);
  if (taken?.ok !== true) {
    return;
  }
  const lease = taken.value;
  try {
    settleOwnerSync(dir);
    const read = ownerIn(dir, runtime.options);
    if (read.kind !== "owner" || !isEveryFieldNamed(read.owner)) {
      // A record that names no one in words where it says a name does not say whose the folder is.
      return;
    }
    const { origin } = read.owner;
    if (!isRecordedHere(originScopeOf(origin, runtime.options.host))) {
      return;
    }
    const folder = { dir, owner: read.owner };
    const found = await launchesIn(runtime, folder, pass);
    if (found === undefined) {
      return;
    }
    if (!(await areAllGone(runtime, origin, { launches: found.launches, reads: pass.reads }))) {
      return;
    }
    if (!isAsRead(runtime, folder, found.records)) {
      // Asked again in the turn that removes: the folder is not what was read, so nothing was proven of it.
      runtime.options.log(
        `seatd-pipe: a runtime folder changed while it was being swept; it is kept (connection ${read.owner.generation})`,
      );
      return;
    }
    removeEndedLaunchDirSync(dir, found.tokens);
    lease.retire();
  } finally {
    lease.release();
  }
}

/**
 * At most `most` of the folders nobody holds, in the order of their names, beginning at another of them each start
 * when there are more than that.
 */
function sweptOf(unheld: readonly string[], most: number): readonly string[] {
  const inOrder = unheld.toSorted();
  if (inOrder.length <= most) {
    return inOrder;
  }
  const first = Math.floor(Math.random() * inOrder.length);
  return [...inOrder.slice(first), ...inOrder.slice(0, first)].slice(0, most);
}

/**
 * Sweeps the folders nobody holds, one after another, under one pass's bounds. A sweep begun before this translator
 * last let its folders go (`epoch`) sweeps nothing more.
 */
async function sweepEach(runtime: Runtime, unheld: readonly string[], epoch: number): Promise<void> {
  const bounds = runtime.options.sweep ?? SWEEP;
  const pass: SweepPass = { reads: groupReadsOfOnePass(), readsLeft: bounds.reads };
  await sweptOf(unheld, bounds.folders).reduce(async (before: Promise<void>, dir): Promise<void> => {
    await before;
    if (runtime.epoch === epoch) {
      await sweep(runtime, dir, pass);
      await nextTurn();
    }
  }, Promise.resolve());
}

export { sweepEach };
