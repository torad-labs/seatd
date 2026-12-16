import { readRowSync, witnessDirStateSync } from "../adapters/host-files/launch-carry-files.adapter.ts";
import { candidatesOf, type KeptFolder, type Runtime } from "./acp-carried-folders.adapter.ts";
import { ownerIn } from "./acp-carried-reads.adapter.ts";
import { isRowId, rowOf } from "./acp-carried-records.policy.ts";
import { eachBatch } from "./acp-carried-turns.adapter.ts";
import { describeError } from "./acp-error.policy.ts";
import type { RowPlace } from "./acp-session-deps.types.ts";

/*
 * Where a row this translator does not hold is recorded (`acp-carried-launches.adapter.ts`), for a Stop of a row that
 * is not its own to answer. That a row is nowhere is said only on proof: every place it could be recorded was read,
 * and none records it. Anything short of that is said to be unread, which Desktop is told as a lookup to try again
 * and never as a task that is not running.
 */

/**
 * What one folder says of a row it may record: nothing, a record this build reads as a row of the folder, or one it
 * does not. A folder this translator holds records the rows of its own connection alone, by that generation.
 */
function rowRecordIn(
  folder: { readonly dir: string; readonly generation?: string | undefined },
  rowId: string,
): "absent" | "row" | "unversioned" | "unread" {
  const read = readRowSync(folder.dir, rowId);
  if (read.kind === "absent") {
    return "absent";
  }
  if (read.kind !== "record") {
    return "unread";
  }
  const row = rowOf(read.text);
  if (row === undefined || (folder.generation !== undefined && row.generation !== folder.generation)) {
    return "unversioned";
  }
  return "row";
}

/** Where a row is not known to be recorded, by how little is known: every place but one that records it. */
type Unplaced = Exclude<RowPlace, "elsewhere">;

/** The less certain of two places: `unread` before `unversioned` before `absent`. */
function lessCertain(one: RowPlace, other: RowPlace): Unplaced {
  if (one === "unread" || other === "unread") {
    return "unread";
  }
  if (one === "unversioned" || other === "unversioned") {
    return "unversioned";
  }
  return "absent";
}

/** What a folder this translator holds says of a row it does not retain for it. */
function placeInKept(kept: KeptFolder, rowId: string): Unplaced {
  const found = rowRecordIn(kept, rowId);
  if (found === "absent") {
    return "absent";
  }
  if (found === "unversioned") {
    return "unversioned";
  }
  // Unread, or a row of a folder held here that was not found a moment ago: it is asked again.
  return "unread";
}

/** What one name under a recovery root says of a row: a folder nobody here holds, or something that is no such folder. */
function placeInCandidate(runtime: Runtime, dir: string, rowId: string): RowPlace {
  const state = witnessDirStateSync(dir);
  if (state === "absent") {
    return "absent";
  }
  if (state === "refused") {
    // Something is there that is not a private folder of this user: whether it records the row is not known.
    return "unread";
  }
  const found = rowRecordIn({ dir, generation: undefined }, rowId);
  if (found === "row" && ownerIn(dir, runtime.options).kind === "owner") {
    return "elsewhere";
  }
  if (found === "absent" || found === "unread") {
    return found;
  }
  // A record that is no row of this build's, or lies in a folder that names no owner: nothing is known of it.
  return "unversioned";
}

/**
 * Where a row this translator does not hold is recorded. Every folder under the recovery roots is asked, its own
 * included, however many there are, a bounded batch at a time. The row is said to be absent only when every place it
 * could be recorded was read and none records it: a record that could not be read, a root that could not be listed,
 * a name under a root that is no private folder of this user, and a take-over that has not yet looked at every
 * folder each leave its absence unproven, and it is then said to be unread.
 */
async function whereIs(runtime: Runtime, rowId: string): Promise<RowPlace> {
  if (!isRowId(rowId)) {
    return "absent";
  }
  let place: RowPlace = "absent";
  if (runtime.takingNow > 0) {
    place = "unread";
  }
  try {
    const unheld = candidatesOf(runtime);
    if (!unheld.isComplete) {
      // A root that could not be listed may hold the row: that it is nowhere is not known.
      place = "unread";
    }
    for (const kept of runtime.kept.values()) {
      place = lessCertain(place, placeInKept(kept, rowId));
    }
    let isElsewhere = false;
    await eachBatch(unheld.dirs, (dirs): boolean => {
      for (const dir of dirs) {
        const found = placeInCandidate(runtime, dir, rowId);
        isElsewhere ||= found === "elsewhere";
        place = lessCertain(place, found);
      }
      return !isElsewhere;
    });
    if (isElsewhere) {
      return "elsewhere";
    }
  } catch (error: unknown) {
    runtime.options.log(`seatd-pipe: the runtime folders could not be searched (${describeError(error)})`);
    return "unread";
  }
  return place;
}

export { whereIs };
