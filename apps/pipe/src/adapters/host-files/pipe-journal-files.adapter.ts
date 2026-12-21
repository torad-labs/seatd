import { closeSync, constants, fstatSync, fsyncSync, ftruncateSync, openSync, writeSync } from "node:fs";
import { encodePipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2";
import type { PipeStreamV2Body, PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import { applyIdentityPatch, createIdentityMapping } from "../../stream-v2/pipe-identity.policy.ts";
import { transitionPipeJournal } from "../../stream-v2/pipe-journal.machine.ts";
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
  buildFileJournalFacade,
  type FileJournalOptions,
  type LiveJournalStore,
  type OpenedFileJournal,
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

function isTerminal(state: PipeJournalState): boolean {
  return state.kind === "sealed" || state.kind === "closedUnsealed";
}

function syncStoreIdentity(
  store: LiveJournalStore,
  patch: PipeIdentityPatch,
  options: { readonly at: number; readonly isPersisted: boolean },
): PipeIdentityMapping {
  store.identity = applyIdentityPatch(store.identity, patch, {
    state: store.state,
    lastSeq: store.frames.length,
    at: options.at,
  });
  if (options.isPersisted) {
    try {
      writeIdentityReceiptSync(store.paths.identityFile, store.identity);
    } catch (error: unknown) {
      if (error instanceof Error) {
        process.stderr.write(`seatd-pipe: could not update identity receipt: ${error.message}\n`);
      }
    }
  }
  return store.identity;
}

function applyStoreTransition(
  store: LiveJournalStore,
  input: Parameters<typeof transitionPipeJournal>[1],
  at: number,
): void {
  const previousKind = store.state.kind;
  const { state: nextState, effects } = transitionPipeJournal(store.state, input);
  store.state = nextState;
  syncStoreIdentity(store, {}, { at, isPersisted: previousKind !== store.state.kind });
  for (const effect of effects) {
    if (effect.kind === "markPipeUnhealthy") {
      store.options.onUnhealthy?.(effect.reason);
    }
  }
}

function commitEncodedFrame(store: LiveJournalStore, bytes: Uint8Array, at: number): string | undefined {
  try {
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
    applyStoreTransition(store, { kind: "appendFailed", reason, isPersistent: true }, at);
    return reason;
  }
}

function appendToStore(
  store: LiveJournalStore,
  body: PipeStreamV2Body,
  appendOptions?: { readonly child?: number; readonly at?: number },
): PipeJournalAppendResult {
  const at = appendOptions?.at ?? store.clock();
  if (isTerminal(store.state) || store.isFdClosed) {
    return { ok: false, reason: "journal is closed" };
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
  const child = appendOptions?.child ?? store.identity.child;
  const seq = store.frames.length + 1;
  const frame: PipeStreamV2Frame = { v: 2, source: store.identity.source, child, seq, at, ...body };
  const encoded = encodePipeStreamV2Frame(frame);
  if (!encoded.ok) {
    return { ok: false, reason: encoded.error.reason };
  }
  const writeFailure = commitEncodedFrame(store, encoded.value, at);
  if (writeFailure !== undefined) {
    return { ok: false, reason: writeFailure };
  }
  store.frames.push(frame);
  const shouldPersist = frame.kind === "closed" || frame.kind === "catalog" || child > store.identity.child;
  if (frame.kind === "closed") {
    applyStoreTransition(
      store,
      { kind: "closedCommitted", seq, exitCode: frame.code, isSealed: frame.isSealed },
      at,
    );
  } else {
    applyStoreTransition(store, { kind: "frameCommitted", seq, isGap: frame.kind === "gap" }, at);
  }
  syncStoreIdentity(
    store,
    { child, ...(frame.kind === "catalog" && { catalogRev: frame.catalogRev }) },
    { at, isPersisted: shouldPersist },
  );
  store.broker.publish(frame, encoded.value.byteLength);
  return { ok: true, frame };
}

function sealStore(
  store: LiveJournalStore,
  exitCode: number,
  sealOptions?: { readonly at?: number },
): PipeJournalAppendResult {
  const at = sealOptions?.at ?? store.clock();
  if (isTerminal(store.state)) {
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
  const source = options.source ?? receipt?.source ?? scanned.source ?? crypto.randomUUID();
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
  if (truncatedBytes > 0 && !isTerminal(store.state)) {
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
