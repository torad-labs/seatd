import { linkSync, renameSync, rmSync, symlinkSync } from "node:fs";
import type { SwapJournal, SwapName, SwapPhase } from "../../upgrade/swap-journal.policy.ts";
import { type DiskFlush, flushPath } from "./durable-files.adapter.ts";
import { entryAt } from "./folder-entry.adapter.ts";
import { closeStaging, PREVIOUS_FOLDER } from "./install-folder.adapter.ts";

/*
 * The steps of a build swap (build-swap.adapter.ts), each safe to run again after a death part way: placing a name of
 * the new build, putting one of the old build back, moving the journal on, keeping the replaced build and ending the
 * swap. Neither direction destroys an entry of the other build: before a name is replaced, the entry there is kept in
 * the swap's `kept/` or `next/` (a hard link, or a link made anew), so a settling that is itself cut off part way can
 * still go either way, and whichever way it ends, the folder holds that build whole and `.seatd-previous` the other.
 */

const JOURNAL_FILE = ".seatd-upgrade.journal";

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
 * Keeps a copy of the folder's entry for `name` in `into`, the swap's `kept/` or `next/`, unless one is there already: a
 * hard link, or a link made anew, flushed before anything replaces the entry. Neither build loses a name while the
 * other is put in place, so a settling cut off part way can still go either way.
 */
function saveEntry(swap: Swap, input: { readonly name: string; readonly into: string }): void {
  const saved = `${input.into}/${input.name}`;
  if (entryAt(saved).kind !== "absent") {
    return;
  }
  duplicateEntry(`${swap.folder}/${input.name}`, saved);
  flushPath(input.into, swap.disk);
}

/** The swap's record of `name`, as the journal has it. */
function entryOf(swap: Swap, name: string): SwapName {
  return swap.journal.names.find((entry) => entry.name === name) ?? { name, was: "absent" };
}

/**
 * Puts one name of the old build back. The new entry in its place is kept in `next/` first (or, for a name the old
 * build did not have, moved there), so nothing of either build is lost and a later run may still go forward.
 */
function restoreName(swap: Swap, entry: SwapName): void {
  const staging = stagingOf(swap);
  const here = `${swap.folder}/${entry.name}`;
  const kept = `${staging}/kept/${entry.name}`;
  const isPlaced = entryAt(`${staging}/next/${entry.name}`).kind === "absent";
  if (entryAt(kept).kind !== "absent") {
    if (isPlaced) {
      saveEntry(swap, { name: entry.name, into: `${staging}/next` });
    }
    renameSync(kept, here);
  } else if (entry.was === "absent" && isPlaced && entryAt(here).kind !== "absent") {
    renameSync(here, `${staging}/next/${entry.name}`);
  }
}

/**
 * Puts the build that was in place back, last placed first, with renames and links alone, so it needs no new room for
 * any build's bytes, and every name of the new build stays in `next/` until the swap ends.
 */
function undoSwap(swap: Swap): void {
  for (const entry of [...swap.journal.names].reverse()) {
    restoreName(swap, entry);
  }
  flushPath(swap.folder, swap.disk);
  endSwap(swap);
}

/**
 * Places one name of the ready build: its entry renamed over the folder's. An old entry no longer kept, as one an undo
 * cut off part way had put back, is kept again first, so the replaced build stays whole.
 */
function placeName(swap: Swap, name: string): void {
  const staging = stagingOf(swap);
  const entry = entryOf(swap, name);
  if (entry.was !== "absent" && entryAt(`${swap.folder}/${name}`).kind !== "absent") {
    saveEntry(swap, { name, into: `${staging}/kept` });
  }
  renameSync(`${staging}/next/${name}`, `${swap.folder}/${name}`);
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

export type { Swap };
export {
  draftOf,
  duplicateEntry,
  endSwap,
  finishSwap,
  JOURNAL_FILE,
  keepReplaced,
  moveJournal,
  placeName,
  restoreName,
  stagingOf,
  undoSwap,
};
