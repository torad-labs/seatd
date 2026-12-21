import { closeSync, constants, fstatSync, fsyncSync, ftruncateSync, openSync, writeSync } from "node:fs";
import { encodePipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2";
import type { PipeStreamV2Body, PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import { applyIdentityPatch, createIdentityMapping } from "../../stream-v2/pipe-identity.policy.ts";
import type { PipeJournalAppendResult } from "../../stream-v2/pipe-journal.port.ts";
import type {
  PipeIdentityMapping,
  PipeIdentityPatch,
  PipeJournalState,
} from "../../stream-v2/pipe-journal.types.ts";
import { createJournalBroker } from "../../stream-v2/pipe-journal-broker.memory.ts";
import { openOwnedSync, writeAllBytesSync } from "./append-file.adapter.ts";
import { writeIdentityReceiptSync } from "./pipe-journal-dir.adapter.ts";
import {
  applyStoreTransition,
  buildFileJournalFacade,
  type FileJournalOptions,
  isAllowedStoreClosedFrame,
  isTerminalStoreState,
  type LiveJournalStore,
  type OpenedFileJournal,
  syncStoreIdentity,
} from "./pipe-journal-facade.adapter.ts";
import { loadJournalDiskState, stateFromJournalFrames } from "./pipe-journal-reader.adapter.ts";

/*
 * Durable filesystem journal for Pipe Stream v2 (`journal.ndjson` + atomic `identity.json` & `watermarks.json`).
 * Frames are committed (`writeSync` + `fsyncSync`) before publishing. Reopening detects a torn tail, truncates
 * at the last whole valid frame (`ftruncateSync` + `fsyncSync`), and commits an explicit `gap` frame.
 */

const APPEND_FLAGS: number =
  constants.O_WRONLY + constants.O_APPEND + constants.O_NOFOLLOW + constants.O_NONBLOCK;
const TRUNCATE_FLAGS: number = constants.O_RDWR + constants.O_NOFOLLOW + constants.O_NONBLOCK;

function truncateTailSync(journalFile: string, validBytes: number): void {
  const fd = openSync(journalFile, TRUNCATE_FLAGS);
  try {
    if (!fstatSync(fd).isFile()) {
      throw new Error(`${journalFile} is not a regular file`);
    }
    ftruncateSync(fd, validBytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function rollbackFailedTail(fd: number, sizeBefore: number): string | undefined {
  try {
    ftruncateSync(fd, sizeBefore);
    fsyncSync(fd);
    return undefined;
  } catch (truncateError: unknown) {
    if (truncateError instanceof Error) {
      return truncateError.message;
    }
    return String(truncateError);
  }
}

function commitEncodedFrame(store: LiveJournalStore, bytes: Uint8Array, at: number): string | undefined {
  let sizeBefore: number | undefined;
  try {
    sizeBefore = fstatSync(store.fd).size;
    writeAllBytesSync(bytes, {
      filePath: store.paths.journalFile,
      writeChunk: (slice: Uint8Array): number => writeSync(store.fd, slice),
    });
    fsyncSync(store.fd);
    return undefined;
  } catch (error: unknown) {
    let reason = String(error);
    if (error instanceof Error) {
      reason = error.message;
    }
    if (sizeBefore !== undefined) {
      const rollbackFailure = rollbackFailedTail(store.fd, sizeBefore);
      if (rollbackFailure !== undefined) {
        store.isFdClosed = true;
        closeSync(store.fd);
        reason = `${reason}; rollback failed: ${rollbackFailure}`;
      }
    }
    applyStoreTransition(store, { kind: "appendFailed", reason, isPersistent: true }, at);
    return reason;
  }
}

function writeOneStoreFrame(
  store: LiveJournalStore,
  body: PipeStreamV2Body,
  options: { readonly child: number; readonly at: number },
): PipeJournalAppendResult {
  const seq = store.frames.length + 1;
  const frame: PipeStreamV2Frame = {
    v: 2,
    source: store.identity.source,
    child: options.child,
    seq,
    at: options.at,
    ...body,
  };
  const encoded = encodePipeStreamV2Frame(frame);
  if (!encoded.ok) {
    applyStoreTransition(
      store,
      { kind: "appendFailed", reason: encoded.error.reason, isPersistent: false },
      options.at,
    );
    return { ok: false, reason: encoded.error.reason };
  }
  const writeFailure = commitEncodedFrame(store, encoded.value, options.at);
  if (writeFailure !== undefined) {
    return { ok: false, reason: writeFailure };
  }
  store.frames.push(frame);
  const shouldPersist =
    frame.kind === "closed" || frame.kind === "catalog" || options.child > store.identity.child;
  if (frame.kind === "closed") {
    applyStoreTransition(
      store,
      { kind: "closedCommitted", seq, exitCode: frame.code, isSealed: frame.isSealed },
      options.at,
    );
  } else {
    applyStoreTransition(store, { kind: "frameCommitted", seq, isGap: frame.kind === "gap" }, options.at);
  }
  syncStoreIdentity(
    store,
    { child: options.child, ...(frame.kind === "catalog" && { catalogRev: frame.catalogRev }) },
    { at: options.at, isPersisted: shouldPersist },
  );
  store.broker.publish(frame, encoded.value.byteLength);
  return { ok: true, frame };
}

function appendToStore(
  store: LiveJournalStore,
  body: PipeStreamV2Body,
  appendOptions?: { readonly child?: number; readonly at?: number },
): PipeJournalAppendResult {
  const at = appendOptions?.at ?? store.clock();
  if (isTerminalStoreState(store.state) || store.isFdClosed) {
    return { ok: false, reason: "journal is closed" };
  }
  if (!isAllowedStoreClosedFrame(store, body)) {
    return { ok: false, reason: "closed frame requires validated seal transition" };
  }
  const fault = store.options.failAppend?.();
  if (fault !== undefined) {
    applyStoreTransition(
      store,
      { kind: "appendFailed", reason: fault.reason, isPersistent: fault.isPersistent },
      at,
    );
    return { ok: false, reason: fault.reason };
  }
  if (store.pendingGapDetail !== undefined && body.kind !== "gap") {
    const detail = store.pendingGapDetail;
    store.pendingGapDetail = undefined;
    const gapWrite = writeOneStoreFrame(
      store,
      { kind: "gap", reason: "append-failed", stream: "journal", detail },
      { child: 0, at },
    );
    if (!gapWrite.ok) {
      store.pendingGapDetail = detail;
      return gapWrite;
    }
  }
  const child = appendOptions?.child ?? store.identity.child;
  return writeOneStoreFrame(store, body, { child, at });
}

function sealStore(
  store: LiveJournalStore,
  exitCode: number,
  sealOptions?: { readonly at?: number },
): PipeJournalAppendResult {
  const at = sealOptions?.at ?? store.clock();
  if (isTerminalStoreState(store.state)) {
    return { ok: false, reason: "journal is closed" };
  }
  if (store.state.kind !== "sealing") {
    applyStoreTransition(store, { kind: "beginSeal", exitCode }, at);
  }
  const isSealed =
    store.state.kind === "sealing" && store.state.openDescriptors === 0 && !store.state.isUnhealthy;
  return appendToStore(store, { kind: "closed", code: exitCode, isSealed }, { child: 0, at });
}

function initStore(
  options: FileJournalOptions,
  clock: () => number,
): { readonly store: LiveJournalStore; readonly truncatedBytes: number } {
  const { paths, receipt, scanned, watermarks } = loadJournalDiskState(
    options.directory,
    options.isExisting === true,
  );
  const source = options.source ?? receipt?.source ?? scanned.source ?? crypto.randomUUID();
  if (
    (scanned.source !== undefined && scanned.source !== source) ||
    (receipt !== undefined && receipt.source !== source)
  ) {
    throw new Error("refusing to recover a different source");
  }
  const truncatedBytes = Math.max(0, scanned.totalBytes - scanned.validBytes);
  if (truncatedBytes > 0) {
    truncateTailSync(paths.journalFile, scanned.validBytes);
  }
  const fd = openOwnedSync(paths.journalFile, APPEND_FLAGS);
  if (!fstatSync(fd).isFile()) {
    closeSync(fd);
    throw new Error(`${paths.journalFile} is not a regular file`);
  }
  const state = stateFromJournalFrames(scanned.frames, receipt);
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
    frames: [...scanned.frames],
    watermarks: new Map(Object.entries(watermarks)),
    broker: createJournalBroker("fsub"),
    clock,
    options,
    state,
    identity: applyIdentityPatch(baseIdentity, {}, { state, lastSeq: scanned.frames.length, at: clock() }),
    pendingGapDetail: undefined,
    isFdClosed: false,
  };
  writeIdentityReceiptSync(paths.identityFile, store.identity);
  return { store, truncatedBytes };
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
    recovery: { committedSeq: store.frames.length, truncatedBytes, gapFrame },
    close: (): void => {
      if (!store.isFdClosed) {
        store.isFdClosed = true;
        closeSync(store.fd);
      }
    },
  };
}

export { openPipeJournalFiles };
