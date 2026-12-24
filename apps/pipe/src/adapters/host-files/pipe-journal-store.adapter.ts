import { closeSync, rmSync } from "node:fs";
import type { PipeStreamV2Body, PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import { applyIdentityPatch, createIdentityMapping } from "../../stream-v2/pipe-identity.policy.ts";
import type {
  PipeIdentityMapping,
  PipeIdentityPatch,
  PipeJournalState,
} from "../../stream-v2/pipe-journal.types.ts";
import { createJournalBroker } from "../../stream-v2/pipe-journal-broker.memory.ts";
import { appendToStore, sealStore } from "./pipe-journal-append.adapter.ts";
import { writeIdentityReceiptSync, writingFor } from "./pipe-journal-dir.adapter.ts";
import {
  applyStoreTransition,
  buildFileJournalFacade,
  type FileJournalOptions,
  isTerminalStoreState,
  type LiveJournalStore,
  type OpenedFileJournal,
  syncStoreIdentity,
} from "./pipe-journal-facade.adapter.ts";
import { APPEND_FLAGS, truncateTailSync } from "./pipe-journal-files.adapter.ts";
import {
  type LoadedJournalDisk,
  loadJournalDiskState,
  stateFromJournalFrames,
} from "./pipe-journal-reader.adapter.ts";

/*
 * Opens a durable journal directory: a new one, or one a launcher left. Reopening detects a torn tail, truncates at
 * the last whole valid frame, and commits an explicit `gap` frame.
 */

function initStore(
  options: FileJournalOptions,
  clock: () => number,
): { readonly store: LiveJournalStore; readonly truncatedBytes: number } {
  const isExisting = options.isExisting === true;
  const loaded = loadJournalDiskState(options.directory, isExisting);
  try {
    return beginStore(options, clock, loaded);
  } catch (error) {
    if (!isExisting) {
      // It was made just now by this call, and could not be begun, so nothing of it is left behind.
      rmSync(options.directory, { recursive: true, force: true });
    }
    throw error;
  }
}

/** The file to write to, which ends with its last whole frame. */
function openActive({ frames, scanned }: LoadedJournalDisk, isExisting: boolean): number {
  if (!isExisting) {
    return frames.begin(APPEND_FLAGS);
  }
  const fd = frames.reopen(APPEND_FLAGS);
  if (scanned.truncatedBytes > 0) {
    truncateTailSync(fd, frames.activeBytes);
  }
  return fd;
}

function beginStore(
  options: FileJournalOptions,
  clock: () => number,
  loaded: LoadedJournalDisk,
): { readonly store: LiveJournalStore; readonly truncatedBytes: number } {
  const { paths, receipt, frames, scanned, watermarks } = loaded;
  const source = options.source ?? receipt?.source ?? frames.source ?? crypto.randomUUID();
  if (
    (frames.source !== undefined && frames.source !== source) ||
    (receipt !== undefined && receipt.source !== source)
  ) {
    throw new Error("refusing to recover a different source");
  }
  if (scanned.hasUnknownLine) {
    throw new Error("the journal holds a line that is no frame this seatd-pipe knows; it is left as it is");
  }
  const fd = openActive(loaded, options.isExisting === true);
  // Live readers may have seen frames the disk never got. Their sequences are not used again.
  frames.resumeAfter(
    Math.max(receipt?.lastSeq ?? 0, ...Object.values(watermarks).map((watermark) => watermark.ackSeq)),
  );
  const state = stateFromJournalFrames(frames, receipt);
  const baseIdentity =
    receipt ??
    createIdentityMapping({
      source,
      ...(options.seat !== undefined && { seat: options.seat }),
      ...(options.episode !== undefined && { episode: options.episode }),
      ...(options.catalogRev !== undefined && { catalogRev: options.catalogRev }),
      at: clock(),
    });
  const store: LiveJournalStore = {
    paths,
    fd,
    frames,
    watermarks: new Map(Object.entries(watermarks)),
    broker: createJournalBroker("fsub"),
    clock,
    options,
    state,
    identity: applyIdentityPatch(baseIdentity, {}, { state, lastSeq: frames.lastSeq, at: clock() }),
    pendingGapDetail: undefined,
    lost: undefined,
    isFdClosed: false,
    isClosed: false,
    isReceiptStale: false,
  };
  try {
    writeIdentityReceiptSync(paths.identityFile, store.identity, writingFor(options.isRequired !== false));
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  return { store, truncatedBytes: scanned.truncatedBytes };
}

/** Creates a new durable journal directory (or reopens an existing one with torn-tail recovery). */
function openPipeJournalFiles(options: FileJournalOptions): OpenedFileJournal {
  const clock = options.now ?? ((): number => Date.now());
  const { store, truncatedBytes } = initStore(options, clock);
  let gapFrame: PipeStreamV2Frame | undefined;
  if (truncatedBytes > 0 && !isTerminalStoreState(store.state)) {
    const gap = appendToStore(
      store,
      {
        kind: "gap",
        reason: "torn-tail",
        stream: "journal",
        detail: "truncated incomplete trailing bytes after crash",
        lostBytes: truncatedBytes,
      },
      { child: 0, at: clock() },
    );
    if (gap.ok) {
      gapFrame = gap.frame;
    }
  }
  const journal = buildFileJournalFacade({
    paths: store.paths,
    writing: writingFor(options.isRequired !== false),
    frames: store.frames,
    watermarks: store.watermarks,
    broker: store.broker,
    clock,
    state: (): PipeJournalState => store.state,
    identity: (): PipeIdentityMapping => store.identity,
    syncIdentity: (patch: PipeIdentityPatch, opts: { readonly at: number; readonly isPersisted: boolean }) =>
      syncStoreIdentity(store, patch, opts),
    descriptorOpened: (): void => applyStoreTransition(store, { kind: "descriptorOpened" }, clock()),
    descriptorSettled: (): void => applyStoreTransition(store, { kind: "descriptorSettled" }, clock()),
    append: (body: PipeStreamV2Body, opts?: { readonly child?: number; readonly at?: number }) =>
      appendToStore(store, body, opts),
    seal: (exitCode: number, opts?: { readonly at?: number }) => sealStore(store, exitCode, opts),
  });
  return {
    journal,
    paths: store.paths,
    recovery: { committedSeq: store.frames.lastSeq, truncatedBytes, gapFrame },
    close: (): void => {
      store.isClosed = true;
      if (!store.isFdClosed) {
        store.isFdClosed = true;
        closeSync(store.fd);
      }
    },
  };
}

export { openPipeJournalFiles };
