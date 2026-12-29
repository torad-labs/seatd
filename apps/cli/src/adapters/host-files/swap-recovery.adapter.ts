import { readFileSync } from "node:fs";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { messageOf } from "@seatd/protocol/thrown-error";
import { type DatabaseState, mayOpenLess } from "../../upgrade/database-guard.policy.ts";
import {
  directionOf,
  parseJournal,
  type SwapDirection,
  type SwapPhase,
} from "../../upgrade/swap-journal.policy.ts";
import type { DiskFlush } from "./durable-files.adapter.ts";
import { entryAt } from "./folder-entry.adapter.ts";
import type { InstallRefusal } from "./install-folder.adapter.ts";
import {
  draftOf,
  endSwap,
  finishSwap,
  JOURNAL_FILE,
  linkNotice,
  placeRemaining,
  restoreBuild,
  type Swap,
  stagingOf,
} from "./swap-steps.adapter.ts";

/*
 * Settling a swap an earlier run left (build-swap.adapter.ts), at the start of every `seatd upgrade`, under the lock.
 * Its journal says how far it got and which schema each build opens; the database as it is now says which way it may
 * go (swap-journal.policy.ts). A swap that may go neither way is left as it is, and the person told what is where.
 */

/** What a run found and settled of a swap an earlier run left: undone, or finished. */
interface Recovered {
  readonly warning?: string;
  readonly kind: "undone" | "finished";
  readonly from: string;
  readonly to: string;
}

/** The version the folder holds once `recovered` is settled. */
function versionAfter(recovered: Recovered): string {
  if (recovered.kind === "undone") {
    return recovered.from;
  }
  return recovered.to;
}

/** What to do about a swap left neither way: what decides it, and where its two builds are. */
function stayRefusal(swap: Swap, reason: string): InstallRefusal {
  const staging = stagingOf(swap);
  const { from, to } = swap.journal;
  return {
    code: "INSTALL_INTERRUPTED",
    reason: `an earlier upgrade from ${from} to ${to} was cut off while placing its files, and its journal is retained: ${reason}. Files of seatd ${from} and ${to} are in the installed folder and ${staging}/kept and ${staging}/next`,
    hint: `seatd upgrade settles this once the database can be read and one of the two builds opens it. A build that opens it can also be installed by hand (docs/deployment.md), after which ${JOURNAL_FILE} and ${staging} are removed`,
  };
}

/** What a swap needs to be settled and no longer has: its folder, or, while placing, the kept build in it. */
function missingPart(swap: Swap, phase: SwapPhase): string | undefined {
  const staging = stagingOf(swap);
  if (entryAt(staging).kind !== "folder") {
    return `its folder ${staging}`;
  }
  if (phase === "placing" && entryAt(`${staging}/kept`).kind !== "folder") {
    return `the old build it kept in ${staging}/kept`;
  }
  if (phase === "placing" && entryAt(`${staging}/next`).kind !== "folder") {
    return `the next build in ${staging}/next`;
  }
  if (phase === "placing" && entryAt(draftOf(swap, "keeping")).kind !== "file") {
    return `the draft ${draftOf(swap, "keeping")}`;
  }
  return undefined;
}

/**
 * Settles a swap an earlier run left, as its journal and the database allow: cut off while keeping the old build, it is
 * finished; cut off while placing names, it is undone while the old build opens the database, finished once only the
 * new one does, and left as it is when neither is known to. Nothing to settle is undefined, and reads no database.
 */
async function recoverSwap(
  folder: string,
  input: { database(stage?: "final"): Promise<DatabaseState>; readonly disk?: DiskFlush | undefined },
): Promise<Result<Recovered | undefined, InstallRefusal>> {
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
  const swap: Swap = { folder, journal: rest, disk: input.disk };
  const missing = missingPart(swap, phase);
  if (missing !== undefined) {
    return err({
      code: "INSTALL_INTERRUPTED",
      reason: `an earlier upgrade from ${rest.from} to ${rest.to} was cut off, and ${missing} is gone, so the swap cannot be safely settled; nothing was changed`,
      hint: `install a build in ${folder} by hand (docs/deployment.md), then remove ${path}; seatd upgrade works again after that`,
    });
  }
  // A WAL writer can have a migration in flight while readers still see the old schema.
  const canDowngrade = phase === "placing" && mayOpenLess(rest.fromOpens, rest.toOpens);
  let stage: "final" | undefined;
  if (canDowngrade) {
    stage = "final";
  }
  const direction = directionOf(journal.value, await input.database(stage));
  if (direction.kind === "stay") {
    return err(stayRefusal(swap, direction.reason));
  }
  try {
    if (direction.kind === "undo") {
      restoreBuild(swap);
      // A database that did not exist at the first read could not be reserved.
      let after: SwapDirection = direction;
      if (canDowngrade) {
        after = directionOf(journal.value, await input.database("final"));
      }
      if (after.kind === "stay") {
        placeRemaining(swap);
        return err(stayRefusal(swap, after.reason));
      }
      if (after.kind === "undo") {
        const warning = linkNotice(swap);
        endSwap(swap);
        return ok({ kind: "undone", from: rest.from, to: rest.to, ...(warning && { warning }) });
      }
    }
    finishSwap(swap, phase);
    return ok({ kind: "finished", from: rest.from, to: rest.to });
  } catch (error: unknown) {
    return err({
      code: "INSTALL_INTERRUPTED",
      reason: `an earlier upgrade from ${rest.from} to ${rest.to} was cut off at "${phase}", and settling it failed: ${messageOf(error)}; its journal is kept at ${path}`,
    });
  }
}

export type { Recovered };
export { recoverSwap, versionAfter };
