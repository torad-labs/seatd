import {
  listRowIdsSync,
  readOwnerSync,
  readRowSync,
} from "../adapters/host-files/launch-carry-files.adapter.ts";
import {
  type CarriedRowRecord,
  type FolderOwner,
  ownerOf,
  rowOf,
  rowTextOf,
} from "./acp-carried-records.policy.ts";
import { eachBatch } from "./acp-carried-turns.adapter.ts";

/*
 * What a runtime folder's records read as (`acp-carried-folders.adapter.ts`). Every read here answers one of three
 * things: what is there, that nothing is there, or that it is not known. A record that could not be read and one that
 * reads as no record of its folder are both not known, and never nothing: only what is there lets anything be done
 * through it, and only what is known not to be there lets anything be removed or called gone or absent.
 */

/** A folder's owner record: the owner it names, that it has none, or that what it has could not be read as one. */
type OwnerRead =
  | { readonly kind: "owner"; readonly owner: FolderOwner }
  | { readonly kind: "absent" }
  | { readonly kind: "unknown" };

function ownerIn(dir: string, options: { log(line: string): void }): OwnerRead {
  const read = readOwnerSync(dir);
  if (read.kind === "absent") {
    return { kind: "absent" };
  }
  if (read.kind === "refused") {
    options.log(`seatd-pipe: a runtime folder's owner could not be read (${read.why})`);
    return { kind: "unknown" };
  }
  const owner = ownerOf(read.text);
  if (owner === undefined) {
    return { kind: "unknown" };
  }
  return { kind: "owner", owner };
}

/** A folder as its rows are read: where it is, and the connection whose rows alone it records. */
interface RecordedFolder {
  readonly dir: string;
  readonly generation: string;
}

/**
 * What a folder says under one row's id: the row it records, that it records none, or that it is not known. A record
 * that could not be read and one that reads as no row of the folder's own connection are both not known: neither
 * says that the folder records no such row.
 */
type RowRead =
  | { readonly kind: "row"; readonly row: CarriedRowRecord }
  | { readonly kind: "absent" }
  | { readonly kind: "unknown" };

function rowIn(folder: RecordedFolder, rowId: string): RowRead {
  const read = readRowSync(folder.dir, rowId);
  if (read.kind === "absent") {
    return { kind: "absent" };
  }
  if (read.kind === "refused") {
    return { kind: "unknown" };
  }
  const row = rowOf(read.text);
  if (row?.rowId !== rowId || row.generation !== folder.generation) {
    return { kind: "unknown" };
  }
  return { kind: "row", row };
}

/** The row a read found, when it found one. */
function rowOfRead(read: RowRead): CarriedRowRecord | undefined {
  if (read.kind === "row") {
    return read.row;
  }
  return undefined;
}

/**
 * A folder's row records, and whether they are all of them: `isComplete` is false when any is not known, or was
 * listed and was not there to read.
 */
interface RowsRead {
  readonly rows: readonly CarriedRowRecord[];
  /**
   * The rows the folder listed that did not read as rows, by the ids they were listed under: a record that is there
   * and is not known, and one that was listed and is not there to read any more. Neither is a row that ended.
   */
  readonly unread: readonly string[];
  readonly isComplete: boolean;
}

/**
 * Every row a folder records, read a bounded batch at a time with the event loop turning between batches. The rows
 * are listed once and read over the turns after, so the two are held to each other: a row that was listed and is not
 * there to read is not a row the folder never recorded, and what the folder records is then not known whole. Its id
 * is kept with the ids of the records that could not be read: which row it is stays known, though nothing else is.
 */
async function rowsInTurns(folder: RecordedFolder): Promise<RowsRead> {
  const listed = listRowIdsSync(folder.dir);
  const rows: CarriedRowRecord[] = [];
  const unread: string[] = [];
  await eachBatch(listed.names, (rowIds): boolean => {
    for (const rowId of rowIds) {
      const read = rowIn(folder, rowId);
      if (read.kind === "row") {
        rows.push(read.row);
      } else {
        // Not known, or gone since it was listed: the listing's word that the row was there still stands.
        unread.push(rowId);
      }
    }
    return true;
  });
  // Every row listed read as a row: none unknown, and none gone since it was listed.
  return { rows, unread, isComplete: listed.isComplete && rows.length === listed.names.length };
}

/** Why what a folder says under a row's id does not prove the row a translator retains for it. */
type RecordDoubt = "unread" | "gone" | "unrecorded" | "changed";

const DOUBT_WORDS: Readonly<Record<RecordDoubt, string>> = {
  unread: "a row's record could not be read",
  gone: "a row's record is gone though nobody ended the row",
  unrecorded: "it holds a record under a row's name that this translator did not record",
  changed: "a row's record is not what was recorded",
};

/**
 * Holds what a folder says under a row's id to the row the translator retains for it (`member`). Nothing when the
 * record is there and is the one recorded, or when no row is retained and none is there. Anything else is a doubt:
 * the folder's records are then not known whole.
 */
function doubtOf(member: CarriedRowRecord | undefined, read: RowRead): RecordDoubt | undefined {
  if (read.kind === "unknown") {
    return "unread";
  }
  if (read.kind === "absent" && member === undefined) {
    return undefined;
  }
  if (read.kind === "absent") {
    return "gone";
  }
  if (member === undefined) {
    return "unrecorded";
  }
  if (rowTextOf(member) !== rowTextOf(read.row)) {
    return "changed";
  }
  return undefined;
}

export type { OwnerRead, RecordDoubt, RowRead, RowsRead };
export { DOUBT_WORDS, doubtOf, ownerIn, rowIn, rowOfRead, rowsInTurns };
