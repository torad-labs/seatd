import {
  chmodSync,
  closeSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import {
  journalText,
  parseJournal,
  type SwapJournal,
  type SwapName,
  type SwapPhase,
} from "../../upgrade/swap-journal.policy.ts";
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
 *      needs no room for the build's bytes.
 *   2. The journal is written beside the build and flushed to the disk before the first rename.
 *   3. Each name of the new build is renamed over the old one: a path always names a whole file, and a running daemon
 *      keeps the library it mapped. A death here is undone by the next run: each kept name renamed back, which needs
 *      no new room either, so the space that ran out cannot stop it.
 *   4. The journal says "keeping", and the kept build becomes `.seatd-previous`. A death here is finished by the next run.
 *   5. The journal is removed, then the swap's folder. A death between the two leaves a folder the next run sweeps.
 */

const JOURNAL_FILE = ".seatd-upgrade.journal";
const JOURNAL_MODE = 0o600;
const RECORD_MODE = 0o644;

/** A swap about to run or being recovered: the installed folder, its private folder, and its journal. */
interface Swap {
  readonly folder: string;
  readonly journal: Omit<SwapJournal, "phase">;
}

/** What a run found and settled of a swap an earlier run left: undone, or finished. */
interface Recovered {
  readonly kind: "undone" | "finished";
  readonly from: string;
  readonly to: string;
}

function stagingOf(swap: Swap): string {
  return `${swap.folder}/${swap.journal.staging}`;
}

/** Flushes a folder's entries to the disk, so a rename in it outlives a power cut. */
function syncFolder(folder: string): void {
  const descriptor = openSync(folder, "r");
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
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

/**
 * Keeps the build in place and returns the swap that would put `ready` there, or why it cannot: a name the build needs
 * holds a folder or something else that is neither a file nor a link. `databaseSchema` is written beside the kept build.
 */
function prepareSwap(input: {
  readonly folder: string;
  readonly staging: string;
  readonly ready: ReadyBuild;
  readonly action: SwapJournal["action"];
  readonly from: string;
  readonly to: string;
  readonly databaseSchema: number;
}): Result<Swap, InstallRefusal> {
  const names: SwapName[] = [];
  for (const name of input.ready.names) {
    const entry = entryAt(`${input.folder}/${name}`);
    if (entry.kind === "link") {
      names.push({ name, was: "link", target: entry.target });
    } else if (entry.kind === "file" || entry.kind === "absent") {
      names.push({ name, was: entry.kind });
    } else {
      return err({
        code: "INSTALL_FAILED",
        reason: `${input.folder}/${name} is neither a file nor a link, so it is not replaced; nothing was replaced`,
      });
    }
  }
  const kept = `${input.staging}/kept`;
  try {
    mkdirSync(kept);
    for (const name of names.filter((entry) => entry.was !== "absent")) {
      duplicateEntry(`${input.folder}/${name.name}`, `${kept}/${name.name}`);
    }
    writeFileSync(`${kept}/${SCHEMA_RECORD}`, `${input.databaseSchema}\n`);
    chmodSync(`${kept}/${SCHEMA_RECORD}`, RECORD_MODE);
  } catch (error: unknown) {
    return err({
      code: "INSTALL_FAILED",
      reason: `the build in place cannot be kept: ${causeOf(error)}; nothing was replaced`,
    });
  }
  const slash = input.staging.lastIndexOf("/");
  return ok({
    folder: input.folder,
    journal: {
      staging: input.staging.slice(slash + 1),
      action: input.action,
      from: input.from,
      to: input.to,
      names,
    },
  });
}

/** Writes the journal at `phase` beside the build, flushed to the disk, in one rename so it is never read half made. */
function writeJournal(swap: Swap, phase: SwapPhase): void {
  const draft = `${stagingOf(swap)}/journal`;
  const descriptor = openSync(draft, "w", JOURNAL_MODE);
  try {
    writeSync(descriptor, journalText({ ...swap.journal, phase }));
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  renameSync(draft, `${swap.folder}/${JOURNAL_FILE}`);
  syncFolder(swap.folder);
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
}

/** Ends a swap: the journal first, then the swap's folder, which only a journal could still have needed. */
function endSwap(swap: Swap): void {
  rmSync(`${swap.folder}/${JOURNAL_FILE}`, { force: true });
  syncFolder(swap.folder);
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
  endSwap(swap);
}

/** Places one name of the ready build: its entry renamed over the folder's. */
function placeName(swap: Swap, name: string): void {
  renameSync(`${stagingOf(swap)}/next/${name}`, `${swap.folder}/${name}`);
}

/** Every name placed after the journal, then the kept build moved and the journal ended: the whole swap after prepare. */
function completeSwap(swap: Swap): Result<readonly SwapName[], InstallRefusal> {
  const staging = stagingOf(swap);
  try {
    writeJournal(swap, "placing");
  } catch (error: unknown) {
    rmSync(`${swap.folder}/${JOURNAL_FILE}`, { force: true });
    return err({
      code: "INSTALL_FAILED",
      reason: `the swap's journal cannot be written: ${causeOf(error)}; nothing was replaced`,
    });
  }
  try {
    for (const entry of swap.journal.names) {
      placeName(swap, entry.name);
    }
  } catch (error: unknown) {
    try {
      undoSwap(swap);
    } catch (undoError: unknown) {
      return err({
        code: "INSTALL_INTERRUPTED",
        reason: `replacing the build failed (${causeOf(error)}), and so did putting the old one back (${causeOf(undoError)}); the old build is kept whole in ${staging}/kept, and the next seatd upgrade puts it back`,
      });
    }
    return err({
      code: "INSTALL_FAILED",
      reason: `replacing the build failed (${causeOf(error)}); the build that was there is back`,
    });
  }
  try {
    writeJournal(swap, "keeping");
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

/**
 * Settles a swap an earlier run left, as its journal says: one cut off while placing names is undone, one cut off
 * while keeping the old build is finished. Nothing to settle is undefined.
 */
function recoverSwap(folder: string): Result<Recovered | undefined, InstallRefusal> {
  const path = `${folder}/${JOURNAL_FILE}`;
  if (entryAt(path).kind === "absent") {
    return ok(undefined);
  }
  const journal = parseJournal(readFileSync(path, "utf8"));
  if (!journal.ok) {
    return err({
      code: "INSTALL_INTERRUPTED",
      reason: `${path} is left from an earlier upgrade, but ${journal.error}; nothing was changed, so look at the folder before upgrading`,
    });
  }
  const { phase, ...rest } = journal.value;
  const swap: Swap = { folder, journal: rest };
  try {
    if (phase === "placing") {
      undoSwap(swap);
      return ok({ kind: "undone", from: rest.from, to: rest.to });
    }
    keepReplaced(swap);
    endSwap(swap);
    return ok({ kind: "finished", from: rest.from, to: rest.to });
  } catch (error: unknown) {
    return err({
      code: "INSTALL_INTERRUPTED",
      reason: `an earlier upgrade from ${rest.from} to ${rest.to} was cut off, and settling it failed: ${causeOf(error)}; its journal is kept at ${path}`,
    });
  }
}

export type { Recovered, Swap };
export { completeSwap, JOURNAL_FILE, placeName, prepareSwap, recoverSwap, writeJournal };
