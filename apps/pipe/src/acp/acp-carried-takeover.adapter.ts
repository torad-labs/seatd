import type { HeldPathLease } from "@seatd/host/path-lease.port";
import {
  retireLaunchWitnessDirSync,
  witnessDirStateSync,
} from "../adapters/host-files/launch-carry-files.adapter.ts";
import { replaceOwnerIfSync, settleOwnerSync } from "../adapters/host-files/launch-owner-files.adapter.ts";
import { candidatesOf, keep, type Runtime } from "./acp-carried-folders.adapter.ts";
import { type AskedSession, carriedLabelOf, mayAdopt } from "./acp-carried-launches.policy.ts";
import { isOwnerAsWritten } from "./acp-carried-owner.policy.ts";
import { ownerIn, rowsInTurns } from "./acp-carried-reads.adapter.ts";
import {
  type CarriedRowRecord,
  type FolderOwner,
  isRowId,
  ownerOf,
  ownerTextOf,
} from "./acp-carried-records.policy.ts";
import { noteAsked } from "./acp-carried-rivals.adapter.ts";
import { sweepEach } from "./acp-carried-sweep.adapter.ts";
import { eachBatch } from "./acp-carried-turns.adapter.ts";
import { loseRow } from "./acp-carried-unkept.adapter.ts";
import { describeError } from "./acp-error.policy.ts";

/*
 * How a runtime folder changes hands (`acp-carried-launches.policy.ts`): kept by its own translator when its
 * connection closes (`acp-carried-retire.adapter.ts`), taken over by a later translator of the same session, let go
 * when the translator exits, and swept when nobody holds it and nothing runs from it
 * (`acp-carried-sweep.adapter.ts`).
 *
 * A folder changes hands only under its lease (`acp-carried-folders.adapter.ts`). A translator that would take a
 * folder over or sweep it takes the lease first, which it is refused while any process holds it, and then reads the
 * folder's owner record again: what it decides, it decides on what the folder says with the lease in hand. A folder
 * whose owner record is not there, is not whole or is another build's is left exactly as it is, by everybody. The
 * owner record is changed only by a compare-and-replace at the file system (`replaceOwnerIfSync`), so it is whole or
 * the one before. Letting a folder go is giving its lease back, which the host also does for a translator that dies.
 *
 * A folder's rows are read over more than one turn, and a lease keeps other translators out, not everything else: it
 * binds only a writer that takes it. So what a take-over was decided on is asked again in the very step that commits
 * it, before anything is written, removed or held: the owner record is replaced only if it still reads as the one the
 * take-over began on, in every field, and no writer can come between that read and the write. One that reads
 * otherwise, or cannot be read, is never written over. The folder is then left as it is, as one found so would have
 * been: it is not held, so the session its record names now may still take it, and nothing is done through its rows
 * (`acp-carried-rivals.adapter.ts`). Desktop is still shown those rows, as rows whose state is not known
 * (`showLeft`).
 *
 * Taking over looks at every folder under the recovery roots, once, at start: which folder is this session's is never
 * decided by a sample. It looks at them a bounded batch at a time, with the event loop turning between batches, and
 * a folder that is there and is not a private folder of this user is said to be one that could not be looked at:
 * what an earlier session left is then not known to have been found whole. Folders that are nobody's to sweep are
 * never among the ones a sweep counts, so they keep no other from being looked at.
 *
 * What a take-over leaves is still there. A folder whose owner record could not be read, one that could not be
 * looked at and one another process holds are each left as they are and are not held; none of them is thereby a
 * folder that records nothing. Which sessions were asked for is kept (`noteAsked`), and whoever acts on a row asks
 * every folder left about it then (`acp-carried-rivals.adapter.ts`), once the take-over has ended.
 */

/** A take-over in hand: which letting-go of this translator's folders it began after. */
interface Taking {
  readonly asked: AskedSession;
  readonly epoch: number;
}

/**
 * Holds the rows a folder taken over listed that did not read as rows: those whose records are there and could not be
 * read, and those that were listed and were not there to read. Desktop was shown each by the translator that recorded
 * it, and nothing says it ended: it is listed, by its id alone, as a row whose state is not known, and is of no
 * launch, for as long as this translator runs. A Stop of it is answered as one that could not be verified, and never
 * as a task that is not running.
 */
function keepUnread(
  runtime: Runtime,
  dir: string,
  unread: { readonly generation: string; readonly rowIds: readonly string[] },
): void {
  for (const rowId of unread.rowIds.filter(isRowId)) {
    const row: CarriedRowRecord = {
      generation: unread.generation,
      rowId,
      toolUseId: rowId,
      launchName: rowId,
      launch: "unnamed",
      taskType: "local_bash",
      isBackgrounded: true,
    };
    loseRow(runtime, { dir, row, why: "unverified" });
    if (!runtime.listed.has(rowId)) {
      runtime.listed.set(rowId, {
        taskId: rowId,
        taskType: "local_bash",
        description: carriedLabelOf(rowId),
      });
    }
  }
}

/** Whether an owner record's text reads as the very record `owner` a take-over began on, in every field. */
function isAsFound(text: string, owner: FolderOwner): boolean {
  const read = ownerOf(text);
  return read !== undefined && isOwnerAsWritten({ kind: "owner", owner: read }, owner);
}

/**
 * Shows the rows of a folder a take-over left because its owner record changed under it: the folder is not held, so
 * the session its owner record now names may still take it, and nothing of it is written, removed or signalled
 * through. Desktop was shown each of its rows by the translator that recorded it, and nothing here says what became
 * of it: each is listed by its id, as a row whose state is not known, for as long as this translator runs, and a Stop
 * of it is answered as one that could not be verified. The rows whose records could not be read are shown so too.
 */
function showLeft(
  runtime: Runtime,
  dir: string,
  left: {
    readonly generation: string;
    readonly rows: readonly CarriedRowRecord[];
    readonly unread: readonly string[];
  },
): void {
  keepUnread(runtime, dir, {
    generation: left.generation,
    rowIds: [...left.rows.map((row) => row.rowId), ...left.unread],
  });
}

/**
 * Keeps a folder whose lease is in hand as this translator's own, of the session it runs. What the folder records
 * is read first, a bounded batch at a time: its owner record names this session only once its rows were read whole
 * under the lease. A folder whose rows could not all be read is held as unproven, its owner record left as it was. A
 * folder whose owner record is no longer the one the take-over began on is not kept at all.
 */
async function adopt(
  runtime: Runtime,
  dir: string,
  held: { readonly lease: HeldPathLease; readonly owner: FolderOwner; readonly epoch: number },
): Promise<void> {
  const { owner } = held;
  const rows = await rowsInTurns({ dir, generation: owner.generation });
  if (runtime.epoch !== held.epoch) {
    // The translator let its folders go while this one was read: it is left as it was found.
    return;
  }
  const isUnproven = !rows.isComplete;
  // What the folder is held to from here on is its owner record as it stands written: this translator's own, once
  // it has written it, and otherwise the one it found. Either is asked of the record in the very step that commits:
  // the record is replaced only if it still reads as the one the take-over began on (`replaceOwnerIfSync`), and an
  // unproven folder is held only if it reads so now.
  let written = owner;
  let isAsBegun: boolean;
  if (isUnproven) {
    isAsBegun = isOwnerAsWritten(ownerIn(dir, runtime.options), owner);
  } else {
    written = { ...owner, session: runtime.options.session };
    isAsBegun = replaceOwnerIfSync(
      dir,
      (text: string): boolean => isAsFound(text, owner),
      ownerTextOf(written),
    );
  }
  if (!isAsBegun) {
    runtime.options.log(
      `seatd-pipe: a runtime folder's owner record changed while the folder was being taken over; it is left as it is, nothing is done through its rows, and they are shown as unresolved (connection ${owner.generation})`,
    );
    showLeft(runtime, dir, { generation: owner.generation, rows: rows.rows, unread: rows.unread });
    return;
  }
  retireLaunchWitnessDirSync(dir);
  runtime.leases.set(dir, held.lease);
  keep(runtime, dir, { owner: written, isUnproven, rows: rows.rows, describe: carriedLabelOf });
  keepUnread(runtime, dir, { generation: owner.generation, rowIds: rows.unread });
  let how = "";
  if (isUnproven) {
    how = ", not all of them read: kept as unresolved";
  }
  runtime.options.log(
    `seatd-pipe: took over the commands of connection ${owner.generation} (${rows.rows.length} row(s)${how})`,
  );
}

/**
 * Looks at one folder this translator does not hold, with its lease in hand: taken over when it is of the session
 * asked for, and otherwise let go again. True when the folder is one a sweep may look at: nobody holds it, and its
 * owner record is this build's.
 */
async function takeOrLeave(runtime: Runtime, dir: string, taking: Taking): Promise<boolean> {
  const { options } = runtime;
  const taken = options.lease?.take(dir);
  if (taken?.ok !== true) {
    return false;
  }
  const lease = taken.value;
  let isSweepable = false;
  try {
    settleOwnerSync(dir);
    const read = ownerIn(dir, options);
    isSweepable = read.kind === "owner";
    if (
      read.kind === "owner" &&
      mayAdopt(read.owner, { ...taking.asked, pidDomain: options.host.pidDomain })
    ) {
      isSweepable = false;
      await adopt(runtime, dir, { lease, owner: read.owner, epoch: taking.epoch });
    }
  } catch (error: unknown) {
    options.log(`seatd-pipe: a runtime folder could not be taken over (${describeError(error)})`);
  }
  if (runtime.leases.get(dir) !== lease) {
    lease.release();
  }
  return isSweepable;
}

/** What looking at one name under a recovery root found: a folder a sweep may look at, one that could not be looked at, or neither. */
async function lookAt(
  runtime: Runtime,
  dir: string,
  taking: Taking,
): Promise<"sweepable" | "refused" | "left"> {
  if (runtime.leases.has(dir)) {
    return "left";
  }
  const state = witnessDirStateSync(dir);
  if (state === "absent") {
    return "left";
  }
  if (state === "refused") {
    // Something is there that is not a private folder of this user: what it holds is not known, and is not read.
    return "refused";
  }
  if (await takeOrLeave(runtime, dir, taking)) {
    return "sweepable";
  }
  return "left";
}

/**
 * Looks at every folder under the recovery roots that this translator does not hold, a bounded batch at a time, and
 * takes over each that is of the session asked for. Answers the folders a sweep may look at.
 */
async function takeEach(runtime: Runtime, taking: Taking): Promise<readonly string[]> {
  const found = candidatesOf(runtime);
  const unheld: string[] = [];
  let { isComplete } = found;
  await eachBatch(found.dirs, async (dirs): Promise<boolean> => {
    if (runtime.epoch !== taking.epoch) {
      return false;
    }
    const looked = await Promise.all(dirs.map((dir) => lookAt(runtime, dir, taking)));
    for (const [index, dir] of dirs.entries()) {
      if (looked[index] === "sweepable") {
        unheld.push(dir);
      }
      isComplete &&= looked[index] !== "refused";
    }
    return true;
  });
  if (!isComplete) {
    runtime.options.log(
      "seatd-pipe: the runtime folders could not all be listed; what an earlier session left may be missed",
    );
  }
  return unheld;
}

/**
 * Takes over what an earlier translator of `asked`'s session left, then sweeps what nobody can use. `taken` settles
 * once every folder was looked at and each of the session's is held; `swept` settles after it, when the sweep is
 * done. Neither fails. A take-over begun while another runs begins when that one has ended.
 */
function takeOverFolders(
  runtime: Runtime,
  asked: AskedSession,
): { readonly taken: Promise<void>; readonly swept: Promise<void> } {
  const { options } = runtime;
  const taking: Taking = { asked, epoch: runtime.epoch };
  noteAsked(runtime, asked);
  runtime.takingNow += 1;
  const found = runtime.taking.then(() => takeEach(runtime, taking));
  const taken = found
    .then(
      (): void => undefined,
      (error: unknown): void => {
        options.log(`seatd-pipe: the runtime folders could not be taken over (${describeError(error)})`);
      },
    )
    .then((): void => {
      runtime.takingNow -= 1;
    });
  runtime.taking = taken;
  // The session does not wait on what nobody uses, and a folder not swept now is looked at next start.
  const swept = found
    .then((unheld) => sweepEach(runtime, unheld, taking.epoch))
    .then(
      (): void => undefined,
      (error: unknown): void => {
        options.log(`seatd-pipe: a runtime folder could not be swept (${describeError(error)})`);
      },
    );
  return { taken, swept };
}

/** Lets go of every folder this translator holds, for a process that is exiting: nothing of them is used after. */
function releaseFolders(runtime: Runtime): void {
  runtime.epoch += 1;
  const leases = [...runtime.leases.values()];
  for (const kept of runtime.kept.values()) {
    kept.launches.close();
  }
  runtime.kept.clear();
  runtime.made.clear();
  runtime.shown.clear();
  runtime.unkept.clear();
  runtime.lost.clear();
  runtime.leases.clear();
  for (const lease of leases) {
    lease.release();
  }
}

export { releaseFolders, takeOverFolders };
