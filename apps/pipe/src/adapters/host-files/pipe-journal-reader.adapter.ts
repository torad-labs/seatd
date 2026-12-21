import { parsePipeStreamV2Line } from "@seatd/protocol/pipe-stream-v2";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import { applyIdentityPatch, createIdentityMapping } from "../../stream-v2/pipe-identity.policy.ts";
import { INITIAL_JOURNAL_STATE } from "../../stream-v2/pipe-journal.machine.ts";
import type { PipeJournalReadOnly } from "../../stream-v2/pipe-journal.port.ts";
import type {
  PipeConsumerWatermark,
  PipeIdentityMapping,
  PipeJournalState,
  PipeStreamSnapshot,
} from "../../stream-v2/pipe-journal.types.ts";
import { projectPipeSnapshot } from "../../stream-v2/pipe-snapshot.policy.ts";
import {
  createPrivateJournalDir,
  type JournalPaths,
  readIdentityReceiptSync,
  readWatermarksReceiptSync,
  verifyExistingPrivateJournalDir,
} from "./pipe-journal-dir.adapter.ts";
import { readPrivateBytesSync } from "./private-record.adapter.ts";

/*
 * Post-exit read-only journal reader and torn-tail scanner for Pipe Stream v2.
 * Reads `journal.ndjson`, `identity.json`, and `watermarks.json` from a private 0700 directory
 * without requiring the launcher or its live socket to still exist.
 */

const LINE_FEED = 0x0a;

interface ScannedJournal {
  readonly frames: PipeStreamV2Frame[];
  readonly validBytes: number;
  readonly totalBytes: number;
  readonly source: string | undefined;
}

interface ReadOnlyFileJournal {
  readonly reader: PipeJournalReadOnly;
  readonly recovery: { readonly validBytes: number; readonly truncatedBytes: number };
  readonly paths: JournalPaths;
}

function scanJournalBytes(bytes: Uint8Array): ScannedJournal {
  const frames: PipeStreamV2Frame[] = [];
  const textDecoder = new TextDecoder("utf-8", { fatal: true });
  let offset = 0;
  let validBytes = 0;
  let source: string | undefined;
  while (offset < bytes.byteLength) {
    const newline = bytes.indexOf(LINE_FEED, offset);
    if (newline === -1) {
      break;
    }
    const parsed = parsePipeStreamV2Line(bytes.subarray(offset, newline), textDecoder);
    if (!parsed.ok) {
      break;
    }
    const { value: frame } = parsed;
    source ??= frame.source;
    if (frame.source !== source || frame.seq !== frames.length + 1 || frames.at(-1)?.kind === "closed") {
      throw new Error("journal source, sequence or closure conflict");
    }
    frames.push(frame);
    offset = newline + 1;
    validBytes = offset;
  }
  return { frames, validBytes, totalBytes: bytes.byteLength, source };
}

function readExistingJournalBytes(journalFile: string): Uint8Array {
  try {
    return readPrivateBytesSync(journalFile);
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return new Uint8Array(0);
    }
    throw error;
  }
}

function stateFromJournalFrames(
  frames: readonly PipeStreamV2Frame[],
  receipt: PipeIdentityMapping | undefined,
): PipeJournalState {
  const last = frames.at(-1);
  const hasGap = frames.some((frame) => frame.kind === "gap");
  if (last?.kind === "closed") {
    if (last.isSealed) {
      return { kind: "sealed", exitCode: last.code, hasGap, closedSeq: last.seq };
    }
    return {
      kind: "closedUnsealed",
      exitCode: last.code,
      reason: "journal closed unsealed",
      hasGap: true,
      closedSeq: last.seq,
    };
  }
  if (receipt?.health === "unhealthy") {
    return { kind: "unhealthy", openDescriptors: 0, reason: "recorded unhealthy", hasGap: true };
  }
  if (frames.length > 0 || receipt !== undefined) {
    return { kind: "unhealthy", openDescriptors: 0, reason: "recovered unclosed journal", hasGap: true };
  }
  return { ...INITIAL_JOURNAL_STATE, hasGap };
}

function sliceFramesRange(
  frames: readonly PipeStreamV2Frame[],
  fromSeq: number,
  toSeq: number,
): readonly PipeStreamV2Frame[] {
  if (fromSeq < 1 || toSeq < fromSeq) {
    return [];
  }
  return frames.slice(fromSeq - 1, toSeq);
}

function sliceFramesAfter(
  frames: readonly PipeStreamV2Frame[],
  cursorSeq: number,
  readOptions?: { readonly limit?: number },
): readonly PipeStreamV2Frame[] {
  const slice = frames.slice(Math.max(0, cursorSeq));
  if (readOptions?.limit !== undefined && readOptions.limit >= 0) {
    return slice.slice(0, readOptions.limit);
  }
  return slice;
}

function snapshotFramesAt(
  frames: readonly PipeStreamV2Frame[],
  options: {
    readonly seq?: number;
    readonly identity: PipeIdentityMapping;
    readonly health: PipeJournalState["kind"];
    readonly watermarks: Readonly<Record<string, PipeConsumerWatermark>>;
  },
): PipeStreamSnapshot {
  let target = frames.length;
  if (options.seq !== undefined) {
    target = Math.max(0, Math.min(options.seq, frames.length));
  }
  return projectPipeSnapshot({
    frames,
    atSeq: target,
    identity: options.identity,
    health: options.health,
    watermarks: options.watermarks,
  });
}

/** Discovers and opens a durable journal directory read-only after launcher exit. */
function openPipeJournalReader(directory: string): ReadOnlyFileJournal {
  const paths = verifyExistingPrivateJournalDir(directory);
  const receipt = readIdentityReceiptSync(paths.identityFile);
  const scanned = scanJournalBytes(readExistingJournalBytes(paths.journalFile));
  if (scanned.source !== undefined && receipt !== undefined && receipt.source !== scanned.source) {
    throw new Error("journal source differs from identity");
  }
  const truncatedBytes = Math.max(0, scanned.totalBytes - scanned.validBytes);
  const watermarks = readWatermarksReceiptSync(paths.watermarksFile);
  const state = stateFromJournalFrames(scanned.frames, receipt);
  const source = receipt?.source ?? scanned.source;
  if (source === undefined) {
    throw new Error("the stream-v2 directory holds neither an identity receipt nor journal frames");
  }
  const baseIdentity = receipt ?? createIdentityMapping({ source, at: 0 });
  const identity = applyIdentityPatch(
    baseIdentity,
    {},
    { state, lastSeq: scanned.frames.length, at: baseIdentity.updatedAt },
  );
  const reader: PipeJournalReadOnly = {
    identity: (): PipeIdentityMapping => identity,
    health: (): PipeJournalState => state,
    range: (fromSeq: number, toSeq: number) => sliceFramesRange(scanned.frames, fromSeq, toSeq),
    after: (cursorSeq: number, readOptions?: { readonly limit?: number }) =>
      sliceFramesAfter(scanned.frames, cursorSeq, readOptions),
    snapshotAt: (seq?: number) =>
      snapshotFramesAt(scanned.frames, {
        ...(seq !== undefined && { seq }),
        identity,
        health: state.kind,
        watermarks,
      }),
    watermarkOf: (consumer: string): PipeConsumerWatermark | undefined => watermarks[consumer],
  };
  return { reader, recovery: { validBytes: scanned.validBytes, truncatedBytes }, paths };
}

interface LoadedJournalDisk {
  readonly paths: JournalPaths;
  readonly receipt: PipeIdentityMapping | undefined;
  readonly scanned: ScannedJournal;
  readonly watermarks: Readonly<Record<string, PipeConsumerWatermark>>;
}

function loadJournalDiskState(directory: string, isExisting: boolean): LoadedJournalDisk {
  if (isExisting) {
    const paths = verifyExistingPrivateJournalDir(directory);
    return {
      paths,
      receipt: readIdentityReceiptSync(paths.identityFile),
      scanned: scanJournalBytes(readExistingJournalBytes(paths.journalFile)),
      watermarks: readWatermarksReceiptSync(paths.watermarksFile),
    };
  }
  return {
    paths: createPrivateJournalDir(directory),
    receipt: undefined,
    scanned: { frames: [], validBytes: 0, totalBytes: 0, source: undefined },
    watermarks: {},
  };
}

export type { LoadedJournalDisk, ReadOnlyFileJournal, ScannedJournal };
export {
  loadJournalDiskState,
  openPipeJournalReader,
  readExistingJournalBytes,
  scanJournalBytes,
  sliceFramesAfter,
  sliceFramesRange,
  snapshotFramesAt,
  stateFromJournalFrames,
};
