import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  readdirSync,
  statSync,
  writeSync,
} from "node:fs";
import { journalSegmentsOf } from "@seatd/protocol/pipe-journal-segments";
import type { PipeStreamV2Body } from "@seatd/protocol/pipe-stream-v2.types";
import { writeAllBytesSync } from "./append-file.adapter.ts";
import type { LiveJournalStore } from "./pipe-journal-facade.adapter.ts";

/*
 * The bytes of a journal: how a frame gets into the active file, and how one file follows another.
 */

const APPEND_FLAGS: number =
  constants.O_WRONLY + constants.O_APPEND + constants.O_NOFOLLOW + constants.O_NONBLOCK;
const SEGMENT_BYTES = 16_777_216;
const UNSYNCED: ReadonlySet<PipeStreamV2Body["kind"]> = new Set(["output", "process"]);
/**
 * What a model writes comes in many small pieces, and the turn's end, which is synced, says what they came to. How far
 * a program is may change with every line, and is read from output that is not synced either.
 */
const UNSYNCED_FACTS: ReadonlySet<string> = new Set(["said", "progress"]);

function messageOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function truncateTailSync(fd: number, validBytes: number): void {
  if (!fstatSync(fd).isFile()) {
    throw new Error("the journal is not a regular file");
  }
  ftruncateSync(fd, validBytes);
  fsyncSync(fd);
}

/** Takes a half-written frame back out of the active file. Without that the journal cannot be written to again. */
function rollbackFailedTail(store: LiveJournalStore): string | undefined {
  const { fd, frames } = store;
  try {
    if (fstatSync(fd).size > frames.activeBytes) {
      ftruncateSync(fd, frames.activeBytes);
    }
    return undefined;
  } catch (error: unknown) {
    store.isFdClosed = true;
    closeSync(fd);
    return messageOf(error);
  }
}

interface WriteFailure {
  readonly reason: string;
  readonly isPersistent: boolean;
}

/** Whether the disk has to have a frame before anybody reads it: a power cut then takes nothing somebody acted on. */
function isSyncedFirst({ options }: LiveJournalStore, frame: PipeStreamV2Body): boolean {
  if (options.isRequired === false || UNSYNCED.has(frame.kind)) {
    return false;
  }
  return frame.kind !== "fact" || !UNSYNCED_FACTS.has(frame.fact);
}

/** Why the frame is not in the file, or nothing once it is. */
function writeFrameBytes(
  store: LiveJournalStore,
  bytes: Uint8Array,
  frame: PipeStreamV2Body,
): WriteFailure | undefined {
  if (store.isFdClosed) {
    return { reason: "the journal file is closed", isPersistent: true };
  }
  try {
    writeAllBytesSync(bytes, {
      filePath: store.paths.journalFile,
      writeChunk: (slice: Uint8Array): number => writeSync(store.fd, slice),
    });
    if (isSyncedFirst(store, frame)) {
      fsyncSync(store.fd);
    }
    return undefined;
  } catch (error: unknown) {
    const reason = messageOf(error);
    const rollbackFailure = rollbackFailedTail(store);
    if (rollbackFailure !== undefined) {
      return { reason: `${reason}; rollback failed: ${rollbackFailure}`, isPersistent: true };
    }
    return { reason, isPersistent: true };
  }
}

/** Drops this journal's oldest files once it is known how many it may keep. It is written to meanwhile. */
function trimToBudget(store: LiveJournalStore, isAfterLoss: boolean): void {
  store.options
    .keptBytes?.(isAfterLoss)
    .then((keptBytes) => {
      // A closed journal is an ended one, which goes as a whole.
      if (!store.isClosed) {
        store.frames.trim(keptBytes);
      }
    })
    .catch((error: unknown) => {
      process.stderr.write(`seatd-pipe: old journal files could not be removed: ${messageOf(error)}\n`);
    });
}

/** Goes on in a new file once this one is full. A file that cannot be made leaves this one in use. */
function rollWhenFull(store: LiveJournalStore): boolean {
  const { frames, options, fd } = store;
  if (frames.activeBytes < (options.segmentBytes ?? SEGMENT_BYTES)) {
    return false;
  }
  try {
    // Whatever the record is worth: with a hole between two of its files, none of the journal can be read.
    fsyncSync(fd);
    store.fd = frames.roll(APPEND_FLAGS);
  } catch (error: unknown) {
    process.stderr.write(`seatd-pipe: the journal stays in its full file: ${messageOf(error)}\n`);
    return false;
  }
  closeSync(fd);
  trimToBudget(store, false);
  return true;
}

/** The files a recording is in, in order: a journal directory's own, or the one file that was named. */
function recordingFilesOf(path: string): string[] {
  if (!statSync(path).isDirectory()) {
    return [path];
  }
  return journalSegmentsOf(readdirSync(path)).map((segment) => `${path}/${segment.name}`);
}

export type { WriteFailure };
export { APPEND_FLAGS, recordingFilesOf, rollWhenFull, trimToBudget, truncateTailSync, writeFrameBytes };
