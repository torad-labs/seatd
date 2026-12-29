import { applyIdentityPatch, createIdentityMapping } from "../../stream/pipe-identity.policy.ts";
import { INITIAL_JOURNAL_STATE } from "../../stream/pipe-journal.machine.ts";
import type { PipeJournalReadOnly } from "../../stream/pipe-journal.port.ts";
import type {
  PipeConsumerWatermark,
  PipeIdentityMapping,
  PipeJournalState,
  PipeStreamSnapshot,
} from "../../stream/pipe-journal.types.ts";
import { projectPipeSnapshot, snapshotOfState } from "../../stream/pipe-snapshot.policy.ts";
import {
  createPrivateJournalDir,
  type JournalPaths,
  readIdentityReceiptSync,
  readWatermarksReceiptSync,
  verifyExistingPrivateJournalDir,
} from "./pipe-journal-dir.adapter.ts";
import { JournalFrames, type ScannedJournal } from "./pipe-journal-frames.adapter.ts";

/*
 * Post-exit read-only journal reader and torn-tail scanner for Pipe Stream v2.
 * Reads the journal's files, `identity.json`, and `watermarks.json` from a private 0700 directory
 * without requiring the launcher or its live socket to still exist.
 */

interface ReadOnlyFileJournal {
  readonly reader: PipeJournalReadOnly;
  readonly recovery: { readonly truncatedBytes: number };
}

function stateFromJournalFrames(
  frames: JournalFrames,
  receipt: PipeIdentityMapping | undefined,
): PipeJournalState {
  const {
    last,
    tip: { hasGap },
  } = frames;
  if (last?.kind === "closed") {
    if (last.isSealed) {
      return { kind: "sealed", hasGap };
    }
    return { kind: "closedUnsealed", hasGap: true };
  }
  if (last !== undefined || receipt !== undefined) {
    // It never closed, so its launcher is gone and nobody knows what it did not record.
    return { kind: "unhealthy", openDescriptors: 0, hasGap: true };
  }
  return { ...INITIAL_JOURNAL_STATE, hasGap };
}

/** What was open at a sequence. The latest is kept at hand; an earlier one is read again from the files. */
function journalSnapshot(
  frames: JournalFrames,
  seq: number | undefined,
  facts: {
    readonly identity: PipeIdentityMapping;
    readonly health: PipeJournalState["kind"];
    readonly watermarks: Readonly<Record<string, PipeConsumerWatermark>>;
  },
): PipeStreamSnapshot {
  if (seq === undefined || seq >= frames.lastSeq) {
    return snapshotOfState(frames.tip, { ...facts, isAtTip: true });
  }
  return projectPipeSnapshot({ ...facts, isAtTip: false, frames: frames.from(1), atSeq: Math.max(0, seq) });
}

/** Discovers and opens a durable journal directory read-only after launcher exit. */
function openPipeJournalReader(directory: string): ReadOnlyFileJournal {
  const paths = verifyExistingPrivateJournalDir(directory);
  const receipt = readIdentityReceiptSync(paths.identityFile);
  const frames = new JournalFrames(paths.directory);
  const scanned = frames.scan();
  if (frames.source !== undefined && receipt !== undefined && receipt.source !== frames.source) {
    throw new Error("journal source differs from identity");
  }
  const watermarks = readWatermarksReceiptSync(paths.watermarksFile);
  const state = stateFromJournalFrames(frames, receipt);
  const source = receipt?.source ?? frames.source;
  if (source === undefined) {
    throw new Error("the stream-v2 directory holds neither an identity receipt nor journal frames");
  }
  const baseIdentity = receipt ?? createIdentityMapping({ source, at: 0 });
  const identity = applyIdentityPatch(
    baseIdentity,
    {},
    { state, lastSeq: frames.lastSeq, at: baseIdentity.updatedAt },
  );
  const reader: PipeJournalReadOnly = {
    identity: (): PipeIdentityMapping => identity,
    health: (): PipeJournalState => state,
    after: (cursorSeq: number) => frames.after(cursorSeq),
    from: (seq: number) => frames.from(seq),
    snapshotAt: (seq?: number) => journalSnapshot(frames, seq, { identity, health: state.kind, watermarks }),
  };
  return { reader, recovery: scanned };
}

interface LoadedJournalDisk {
  readonly paths: JournalPaths;
  readonly receipt: PipeIdentityMapping | undefined;
  readonly frames: JournalFrames;
  readonly scanned: ScannedJournal;
  readonly watermarks: Readonly<Record<string, PipeConsumerWatermark>>;
}

function loadJournalDiskState(directory: string, isExisting: boolean): LoadedJournalDisk {
  const frames = new JournalFrames(directory);
  if (isExisting) {
    const paths = verifyExistingPrivateJournalDir(directory);
    return {
      paths,
      receipt: readIdentityReceiptSync(paths.identityFile),
      frames,
      scanned: frames.scan(),
      watermarks: readWatermarksReceiptSync(paths.watermarksFile),
    };
  }
  return {
    paths: createPrivateJournalDir(directory),
    receipt: undefined,
    frames,
    scanned: { truncatedBytes: 0, hasUnknownLine: false },
    watermarks: {},
  };
}

export type { LoadedJournalDisk, ReadOnlyFileJournal };
export { journalSnapshot, loadJournalDiskState, openPipeJournalReader, stateFromJournalFrames };
