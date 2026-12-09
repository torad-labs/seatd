import { chmodSync, linkSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import type { DatabaseState } from "../../upgrade/database-guard.policy.ts";
import {
  directionOf,
  journalText,
  nextRunText,
  type SwapDirection,
  type SwapJournal,
  type SwapName,
  type SwapPhase,
} from "../../upgrade/swap-journal.policy.ts";
import { type DiskFlush, flushFolder, flushPath } from "./durable-files.adapter.ts";
import { causeOf, entryAt } from "./folder-entry.adapter.ts";
import {
  closeStaging,
  type InstallRefusal,
  PREVIOUS_FOLDER,
  SCHEMA_RECORD,
} from "./install-folder.adapter.ts";
import type { ReadyBuild } from "./release-unpack.adapter.ts";

/*
 * Replacing the installed build with a ready one while the programs it runs keep running, so that at every moment the
 * folder holds the old build or the new one, whole, or a journal that says which and how to get there.
 *
 *   1. The build in place is kept first: each name hard-linked (a link made anew) into the swap's `kept/`, which
 *      needs no room for the build's bytes. Both journals the swap will need are written into its folder now, while
 *      there may still be room, and every file and folder of it is flushed to the disk.
 *   2. The "placing" journal is renamed beside the build, before the first rename of a name.
 *   3. Each name of the new build is renamed over the old one: a path always names a whole file, and a running daemon
 *      keeps the library it mapped. A death here is settled by the next run, back or forward as the database allows
 *      (swap-journal.policy.ts); going back renames each kept name back, which needs no new room either.
 *   4. The "keeping" journal is renamed over the first, which needs no new room, and the kept build becomes
 *      `.seatd-previous`. A death here is finished by the next run.
 *   5. The journal is removed, then the swap's folder. A death between the two leaves a folder the next run sweeps.
 */

const JOURNAL_FILE = ".seatd-upgrade.journal";
const JOURNAL_MODE = 0o600;
const RECORD_MODE = 0o644;

/** A swap about to run or being recovered: the installed folder, its journal, and how its writes reach the disk. */
interface Swap {
  readonly folder: string;
  readonly journal: Omit<SwapJournal, "phase">;
  readonly disk?: DiskFlush | undefined;
}

function stagingOf(swap: Swap): string {
  return `${swap.folder}/${swap.journal.staging}`;
}

/** Where the journal of `phase` waits in the swap's folder until it is renamed beside the build. */
function draftOf(swap: Swap, phase: SwapPhase): string {
  return `${stagingOf(swap)}/journal-${phase}`;
}

/** Puts a copy of the entry at `from` at `to`: a hard link to the same file, or a new link naming the same target. */
function duplicateEntry(from: string, to: string): void {
  const entry = entryAt(from);
  if (entry.kind === "link") {
    symlinkSync(entry.target, to);
  } else {
    linkSync(from, to);
  }
}

/** What each of the build's names is in the folder now, or the name that is neither a file nor a link. */
function namesNow(folder: string, ready: ReadyBuild): Result<readonly SwapName[], string> {
  const names: SwapName[] = [];
  for (const name of ready.names) {
    const entry = entryAt(`${folder}/${name}`);
    if (entry.kind === "link") {
      names.push({ name, was: "link", target: entry.target });
    } else if (entry.kind === "file" || entry.kind === "absent") {
      names.push({ name, was: entry.kind });
    } else {
      return err(name);
    }
  }
  return ok(names);
}

/** Keeps the build in place, writes both journals, and flushes all of it, the ready build too, to the disk. */
function keepAndFlush(swap: Swap, input: { readonly ready: ReadyBuild; readonly keptOpens: number }): void {
  const staging = stagingOf(swap);
  const kept = `${staging}/kept`;
  mkdirSync(kept);
  for (const name of swap.journal.names.filter((entry) => entry.was !== "absent")) {
    duplicateEntry(`${swap.folder}/${name.name}`, `${kept}/${name.name}`);
  }
  writeFileSync(`${kept}/${SCHEMA_RECORD}`, `${input.keptOpens}\n`);
  chmodSync(`${kept}/${SCHEMA_RECORD}`, RECORD_MODE);
  for (const phase of ["placing", "keeping"] as const) {
    writeFileSync(draftOf(swap, phase), journalText({ ...swap.journal, phase }), { mode: JOURNAL_MODE });
  }
  flushFolder(input.ready.folder, swap.disk);
  flushFolder(kept, swap.disk);
  flushFolder(staging, swap.disk);
  flushPath(swap.folder, swap.disk);
}

/**
 * Keeps the build in place and returns the swap that would put `ready` there, or why it cannot: a name the build needs
 * holds a folder or something else that is neither a file nor a link, or the disk took none of it. `keptOpens` is the
 * database schema the kept build is known to open, written beside it for a later `--rollback`.
 */
function prepareSwap(input: {
  readonly folder: string;
  readonly staging: string;
  readonly ready: ReadyBuild;
  readonly action: SwapJournal["action"];
  readonly from: string;
  readonly to: string;
  readonly fromOpens: number | undefined;
  readonly toOpens: number | undefined;
  readonly keptOpens: number;
  readonly disk?: DiskFlush | undefined;
}): Result<Swap, InstallRefusal> {
  const names = namesNow(input.folder, input.ready);
  if (!names.ok) {
    return err({
      code: "INSTALL_FAILED",
      reason: `${input.folder}/${names.error} is neither a file nor a link, so it is not replaced; nothing was replaced`,
    });
  }
  const slash = input.staging.lastIndexOf("/");
  const swap: Swap = {
    folder: input.folder,
    journal: {
      staging: input.staging.slice(slash + 1),
      action: input.action,
      from: input.from,
      to: input.to,
      fromOpens: input.fromOpens,
      toOpens: input.toOpens,
      names: names.value,
    },
    disk: input.disk,
  };
  try {
    keepAndFlush(swap, { ready: input.ready, keptOpens: input.keptOpens });
  } catch (error: unknown) {
    return err({
      code: "INSTALL_FAILED",
      reason: `the build in place cannot be kept: ${causeOf(error)}; nothing was replaced`,
    });
  }
  return ok(swap);
}

/** Puts the journal of `phase`, written when the swap was prepared, beside the build: one rename, no new room. */
function moveJournal(swap: Swap, phase: SwapPhase): void {
  renameSync(draftOf(swap, phase), `${swap.folder}/${JOURNAL_FILE}`);
  flushPath(swap.folder, swap.disk);
}

/** Moves the kept build to `.seatd-previous`, the one kept before into the swap's folder. Runs again safely. */
function keepReplaced(swap: Swap): void {
  const kept = `${stagingOf(swap)}/kept`;
  const previous = `${swap.folder}/${PREVIOUS_FOLDER}`;
  if (entryAt(kept).kind === "absent") {
    return;
  }
  if (entryAt(previous).kind !== "absent") {
    renameSync(previous, `${stagingOf(swap)}/discarded-${crypto.randomUUID()}`);
  }
  renameSync(kept, previous);
  flushPath(swap.folder, swap.disk);
}

/** Ends a swap: the journal first, then the swap's folder, which only a journal could still have needed. */
function endSwap(swap: Swap): void {
  rmSync(`${swap.folder}/${JOURNAL_FILE}`, { force: true });
  flushPath(swap.folder, swap.disk);
  closeStaging(stagingOf(swap));
}

/**
 * Puts the build that was in place back, last placed first: each kept name renamed over what replaced it, and a name
 * that was not there before removed once it was placed. Only renames and removals, so it needs no new room.
 */
function undoSwap(swap: Swap): void {
  const staging = stagingOf(swap);
  for (const entry of [...swap.journal.names].reverse()) {
    const kept = `${staging}/kept/${entry.name}`;
    if (entryAt(kept).kind !== "absent") {
      renameSync(kept, `${swap.folder}/${entry.name}`);
    } else if (entry.was === "absent" && entryAt(`${staging}/next/${entry.name}`).kind === "absent") {
      rmSync(`${swap.folder}/${entry.name}`, { force: true });
    }
  }
  flushPath(swap.folder, swap.disk);
  endSwap(swap);
}

/** Places one name of the ready build: its entry renamed over the folder's. */
function placeName(swap: Swap, name: string): void {
  renameSync(`${stagingOf(swap)}/next/${name}`, `${swap.folder}/${name}`);
}

/**
 * Places every name not placed yet, moves the journal on to "keeping" if it is not there, keeps the replaced build and
 * ends the swap: how a swap is finished, by the run that began it or by a later one.
 */
function finishSwap(swap: Swap): void {
  for (const entry of swap.journal.names) {
    if (entryAt(`${stagingOf(swap)}/next/${entry.name}`).kind !== "absent") {
      placeName(swap, entry.name);
    }
  }
  flushPath(swap.folder, swap.disk);
  if (entryAt(draftOf(swap, "keeping")).kind !== "absent") {
    moveJournal(swap, "keeping");
  }
  keepReplaced(swap);
  endSwap(swap);
}

/** Why a swap that failed part way does not go back to the old build. */
function whyNotBack(direction: SwapDirection): string {
  if (direction.kind === "stay") {
    return direction.reason;
  }
  return "a daemon of the new build has moved the database past the old one";
}

/**
 * After placing failed with the journal at "placing": the old build put back when the database still allows it, and
 * otherwise the folder left for the next run, saying what that run will do.
 */
function putBack(
  swap: Swap,
  input: { readonly cause: string; readonly database: DatabaseState },
): InstallRefusal {
  const direction = directionOf({ ...swap.journal, phase: "placing" }, input.database);
  if (direction.kind !== "undo") {
    return {
      code: "INSTALL_INTERRUPTED",
      reason: `replacing the build failed (${input.cause}), and the old build is not put back, as ${whyNotBack(direction)}; ${nextRunText(swap.journal)}`,
    };
  }
  try {
    undoSwap(swap);
  } catch (undoError: unknown) {
    return {
      code: "INSTALL_INTERRUPTED",
      reason: `replacing the build failed (${input.cause}), and so did putting the old one back (${causeOf(undoError)}); the old build is kept whole in ${stagingOf(swap)}/kept, and ${nextRunText(swap.journal)}`,
    };
  }
  return {
    code: "INSTALL_FAILED",
    reason: `replacing the build failed (${input.cause}); the build that was there is back`,
  };
}

/**
 * Every name placed after the journal, then the kept build moved and the journal ended: the whole swap after prepare.
 * `database` is the database as read just before, which decides whether a failure part way puts the old build back.
 */
function completeSwap(swap: Swap, database: DatabaseState): Result<readonly SwapName[], InstallRefusal> {
  try {
    moveJournal(swap, "placing");
  } catch (error: unknown) {
    rmSync(`${swap.folder}/${JOURNAL_FILE}`, { force: true });
    return err({
      code: "INSTALL_FAILED",
      reason: `the swap's journal cannot be put in place: ${causeOf(error)}; nothing was replaced`,
    });
  }
  try {
    for (const entry of swap.journal.names) {
      placeName(swap, entry.name);
    }
    flushPath(swap.folder, swap.disk);
    // The rename alone: once it is done the journal says "keeping", and nothing after it may put the old build back.
    renameSync(draftOf(swap, "keeping"), `${swap.folder}/${JOURNAL_FILE}`);
  } catch (error: unknown) {
    return err(putBack(swap, { cause: causeOf(error), database }));
  }
  try {
    flushPath(swap.folder, swap.disk);
    keepReplaced(swap);
    endSwap(swap);
  } catch (error: unknown) {
    return err({
      code: "INSTALL_INTERRUPTED",
      reason: `the new build is in place, but keeping the old one stopped (${causeOf(error)}); the next seatd upgrade finishes it`,
    });
  }
  return ok(swap.journal.names);
}

export type { Swap };
export { completeSwap, finishSwap, JOURNAL_FILE, moveJournal, placeName, prepareSwap, stagingOf, undoSwap };
