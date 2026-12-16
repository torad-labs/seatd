import type { PathLease } from "@seatd/host/path-lease.port";
import {
  listRowIdsSync,
  readOwnerSync,
  readRowSync,
  removeRowSync,
} from "../adapters/host-files/launch-carry-files.adapter.ts";
import type { RecordRead } from "../adapters/host-files/private-record.adapter.ts";
import { replacePrivateFileSync } from "../adapters/host-files/replace-file.adapter.ts";
import { hostFolderLease } from "../composition/platform.ts";
import { batchesOf } from "./acp-carried-turns.adapter.ts";
import { parseJsonRecordLine, recordField } from "./acp-json.policy.ts";
import type { JsonRecord } from "./acp-json.types.ts";

/*
 * What the tests of a runtime folder that changes under its reader share: the host's own lease, which says when it
 * gives a folder's lease, and a folder's records read and changed as the real adapters read and write them.
 *
 * A translator takes a folder's lease and reads its owner record in one turn, and commits what it decided at a later
 * one. So a change made at the next turn of the event loop after the lease was given (`atNextTurn`) lies between the
 * two, whatever the machine's load: it runs after everything the reader does in the turn it took the lease in, and
 * before anything the reader left for a later turn, which waits behind it.
 */

/** The host's own folder lease, which tells `onGiven` each time it gives the lease of `dir`, before it answers. */
function tellingLease(dir: string, onGiven: () => void): PathLease {
  const host = hostFolderLease();
  if (host === undefined) {
    throw new Error("this platform has no folder lease");
  }
  return {
    begin: (path: string): ReturnType<PathLease["begin"]> => host.begin(path),
    take: (path: string): ReturnType<PathLease["take"]> => {
      const taken = host.take(path);
      if (taken.ok && path === dir) {
        onGiven();
      }
      return taken;
    },
  };
}

/** Runs `change` at the next turn of the event loop: after what runs now, before what was left for later. */
function atNextTurn(change: () => void): void {
  setImmediate(change);
}

/** What a private record reads as, to the adapters that read it: its text, or why it is not read. */
function readAs(read: RecordRead): string {
  if (read.kind === "record") {
    return `record: ${read.text}`;
  }
  if (read.kind === "refused") {
    return `refused: ${read.why}`;
  }
  return "absent";
}

function ownerAs(dir: string): string {
  return readAs(readOwnerSync(dir));
}

function rowAs(dir: string, rowId: string): string {
  return readAs(readRowSync(dir, rowId));
}

/** A record as it reads, as JSON. */
function recordIn(read: RecordRead): JsonRecord {
  let text = "";
  if (read.kind === "record") {
    ({ text } = read);
  }
  const record = parseJsonRecordLine(text.trim());
  if (record === undefined) {
    throw new Error(`no record was read: ${readAs(read)}`);
  }
  return record;
}

function put(path: string, record: JsonRecord): void {
  replacePrivateFileSync(path, `${JSON.stringify(record)}\n`);
}

/** Writes the folder's owner record again, whole and private, with its session named as `id` and all else as it was. */
function putSessionId(dir: string, id: string | null): void {
  const record = recordIn(readOwnerSync(dir));
  put(`${dir}/owner.json`, { ...record, session: { ...recordField(record, "session"), id } });
}

/** Writes the record of the row `rowId` again, whole and private, with `change` made and all else as it was. */
function putRow(dir: string, rowId: string, change: JsonRecord): void {
  const record = { ...recordIn(readRowSync(dir, rowId)), ...change };
  put(`${dir}/rows/${String(record.rowId)}.json`, record);
}

/**
 * The rows of the folder that a reader of all of them reads at a later turn than the one it lists them in, as the
 * folder lists them now: none for a folder whose rows are all read in the turn they are listed in.
 */
function rowsReadLater(dir: string): readonly string[] {
  return batchesOf(listRowIdsSync(dir).names).slice(1).flat();
}

/** Removes the record of the row `rowId`, as the folder's own translator removes one. */
function dropRow(dir: string, rowId: string): void {
  removeRowSync(dir, rowId);
}

export { atNextTurn, dropRow, ownerAs, putRow, putSessionId, rowAs, rowsReadLater, tellingLease };
