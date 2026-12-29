import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { messageOf } from "@seatd/protocol/thrown-error";
import {
  type DatabaseNow,
  type DatabaseRefusal,
  databaseRefusal,
  mayOpenLess,
} from "../../upgrade/database-guard.policy.ts";
import {
  directionOf,
  journalText,
  nextRunText,
  type SwapDirection,
  type SwapJournal,
  type SwapName,
} from "../../upgrade/swap-journal.policy.ts";
import { type DiskFlush, flushFolder, flushPath } from "./durable-files.adapter.ts";
import { entryAt } from "./folder-entry.adapter.ts";
import { type InstallRefusal, SCHEMA_RECORD } from "./install-folder.adapter.ts";
import type { ReadyBuild } from "./release-unpack.adapter.ts";
import {
  checkPlacedLinks,
  draftOf,
  duplicateEntry,
  endSwap,
  JOURNAL_FILE,
  keepReplaced,
  linkNotice,
  moveJournal,
  placeName,
  placeRemaining,
  restoreBuild,
  type Swap,
  stagingOf,
} from "./swap-steps.adapter.ts";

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
 *      (swap-journal.policy.ts); going back renames each kept name back, keeping the new entry in `next/`, which needs no
 *      new room for either build's bytes (swap-steps.adapter.ts).
 *   4. The "keeping" journal is renamed over the first, which needs no new room, and the kept build becomes
 *      `.seatd-previous`. A death here is finished by the next run.
 *   5. The journal is removed, then the swap's folder. A death between the two leaves a folder the next run sweeps.
 */

const JOURNAL_MODE = 0o600;
const RECORD_MODE = 0o644;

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
function keepAndFlush(swap: Swap, input: { readonly ready: ReadyBuild; readonly fromOpens: number }): void {
  const staging = stagingOf(swap);
  const kept = `${staging}/kept`;
  mkdirSync(kept);
  for (const name of swap.journal.names.filter((entry) => entry.was !== "absent")) {
    duplicateEntry(`${swap.folder}/${name.name}`, `${kept}/${name.name}`);
  }
  writeFileSync(`${kept}/${SCHEMA_RECORD}`, `${input.fromOpens}\n`);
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
 * holds a folder or something else that is neither a file nor a link, or the disk took none of it. `fromOpens` is the
 * database schema the kept build is known to open, written beside it for a later `--rollback`.
 */
function prepareSwap(input: {
  readonly folder: string;
  readonly staging: string;
  readonly ready: ReadyBuild;
  readonly action: SwapJournal["action"];
  readonly from: string;
  readonly to: string;
  readonly fromOpens: number;
  readonly toOpens: number | undefined;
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
    keepAndFlush(swap, { ready: input.ready, fromOpens: input.fromOpens });
  } catch (error: unknown) {
    return err({
      code: "INSTALL_FAILED",
      reason: `the build in place cannot be kept: ${messageOf(error)}; nothing was replaced`,
    });
  }
  return ok(swap);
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
async function putBack(
  swap: Swap,
  input: { readonly cause: string; database(stage?: "final"): Promise<DatabaseNow> },
): Promise<InstallRefusal> {
  const journal = { ...swap.journal, phase: "placing" } as const;
  if (entryAt(draftOf(swap, "keeping")).kind !== "file") {
    return {
      code: "INSTALL_INTERRUPTED",
      reason: `replacing the build failed and ${draftOf(swap, "keeping")} is missing; the journal and both builds are retained`,
      hint: "inspect the folder and install a compatible build by hand (docs/deployment.md)",
    };
  }
  const direction = directionOf(journal, (await input.database("final")).state);
  if (direction.kind !== "undo") {
    return {
      code: "INSTALL_INTERRUPTED",
      reason: `replacing the build failed (${input.cause}), and the old build is not put back, as ${whyNotBack(direction)}; ${nextRunText(swap.journal)}`,
    };
  }
  try {
    restoreBuild(swap);
    if (mayOpenLess(journal.fromOpens, journal.toOpens)) {
      const after = directionOf(journal, (await input.database("final")).state);
      if (after.kind !== "undo") {
        placeRemaining(swap);
        return { code: "INSTALL_INTERRUPTED", reason: `${whyNotBack(after)}; ${nextRunText(journal)}` };
      }
    }
    const notice = linkNotice(swap);
    endSwap(swap);
    return {
      code: "INSTALL_FAILED",
      reason: `replacing the build failed (${input.cause}); the build that was there is back${notice}`,
    };
  } catch (undoError: unknown) {
    return {
      code: "INSTALL_INTERRUPTED",
      reason: `replacing the build failed (${input.cause}), and so did putting the old one back (${messageOf(undoError)}); the old build is kept whole in ${stagingOf(swap)}/kept, and ${nextRunText(swap.journal)}`,
    };
  }
}

/** A downgrade refused after placement leaves the earlier rollback slot as well as the original build intact. */
function restoreAfterRefusal(swap: Swap, refused: DatabaseRefusal): InstallRefusal | DatabaseRefusal {
  try {
    restoreBuild(swap);
    const notice = linkNotice(swap);
    endSwap(swap);
    return { ...refused, reason: `${refused.reason}; the original build was restored${notice}` };
  } catch (error: unknown) {
    return {
      code: "INSTALL_INTERRUPTED",
      reason: `${refused.reason}; restoring the original build failed (${messageOf(error)}); ${nextRunText(swap.journal)}`,
    };
  }
}

/**
 * Every name placed after the journal, then the kept build moved and the journal ended: the whole swap after prepare.
 * Keep the placing journal and both builds until a downgrade has seen any migration during placement.
 */
async function completeSwap(
  swap: Swap,
  database: (stage?: "final") => Promise<DatabaseNow>,
): Promise<Result<readonly SwapName[], InstallRefusal | DatabaseRefusal>> {
  try {
    moveJournal(swap, "placing");
  } catch (error: unknown) {
    rmSync(`${swap.folder}/${JOURNAL_FILE}`, { force: true });
    return err({
      code: "INSTALL_FAILED",
      reason: `the swap's journal cannot be put in place: ${messageOf(error)}; nothing was replaced`,
    });
  }
  try {
    for (const entry of swap.journal.names) {
      placeName(swap, entry);
    }
    flushPath(swap.folder, swap.disk);
    const { fromOpens, toOpens, to } = swap.journal;
    if (mayOpenLess(toOpens, fromOpens)) {
      const current = await database("final");
      const refusal = databaseRefusal({
        version: to,
        schema: toOpens,
        inPlace: fromOpens,
        database: current.state,
        path: current.path,
        ...(current.writer !== undefined && { writer: current.writer }),
      });
      if (refusal !== undefined) {
        return err(restoreAfterRefusal(swap, refusal));
      }
    }
    // A trial hard link can outlive the installed sibling while the trial or database read runs.
    checkPlacedLinks(swap);
    // The rename alone: once it is done the journal says "keeping", and nothing after it may put the old build back.
    renameSync(draftOf(swap, "keeping"), `${swap.folder}/${JOURNAL_FILE}`);
  } catch (error: unknown) {
    return err(await putBack(swap, { cause: messageOf(error), database }));
  }
  try {
    flushPath(swap.folder, swap.disk);
    keepReplaced(swap);
    endSwap(swap);
  } catch (error: unknown) {
    return err({
      code: "INSTALL_INTERRUPTED",
      reason: `the new build is in place, but keeping the old one stopped (${messageOf(error)}); the next seatd upgrade finishes it`,
    });
  }
  return ok(swap.journal.names);
}

export { completeSwap, prepareSwap };
