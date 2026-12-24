import { encodePipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2";
import type { PipeStreamV2Body, PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import { clippedFactBody } from "@seatd/protocol/pipe-stream-v2-facts";
import type { PipeJournalAppendResult } from "../../stream-v2/pipe-journal.port.ts";
import {
  applyStoreTransition,
  isAllowedStoreClosedFrame,
  isTerminalStoreState,
  type LiveJournalStore,
  syncStoreIdentity,
} from "./pipe-journal-facade.adapter.ts";
import {
  rollWhenFull,
  trimToBudget,
  type WriteFailure,
  writeFrameBytes,
} from "./pipe-journal-files.adapter.ts";

/*
 * Durable filesystem journal for Pipe Stream v2: `journal.ndjson` and its later files, `identity.json` and
 * `watermarks.json`. A frame is written before it is published, so it outlives this process at once. Where a workflow
 * acts on the record, what it may act on (facts, actions, outcomes, gaps, the end) is also synced first, and that sync
 * covers all output before it. Output waits for the next one, as do the facts that can come with every line (`said`,
 * `progress`), so a program that prints is not slowed to the speed of the disk's syncs. Any other program matters more
 * than its record and waits for the disk only when a file of it is full.
 */

function frameOf(
  store: LiveJournalStore,
  body: PipeStreamV2Body,
  options: { readonly child: number; readonly at: number },
): { readonly frame: PipeStreamV2Frame; readonly bytes: Uint8Array } | { readonly reason: string } {
  const envelope = {
    v: 2,
    source: store.identity.source,
    child: options.child,
    seq: store.frames.lastSeq + 1,
    at: options.at,
  } as const;
  // Twice: first for where the fields stand in the line, then so that a frame written again takes a new place.
  const frame: PipeStreamV2Frame = { ...envelope, ...body, ...envelope };
  const encoded = encodePipeStreamV2Frame(frame);
  if (encoded.ok) {
    return { frame, bytes: encoded.value };
  }
  if (encoded.error.kind === "oversize" && frame.kind === "fact") {
    const clipped: PipeStreamV2Frame = { ...frame, ...clippedFactBody(frame) };
    const shorter = encodePipeStreamV2Frame(clipped);
    if (shorter.ok) {
      return { frame: clipped, bytes: shorter.value };
    }
  }
  return { reason: encoded.error.reason };
}

function noteFrame(store: LiveJournalStore, frame: PipeStreamV2Frame, byteLength: number): void {
  const { at, child, seq } = frame;
  const shouldPersist = frame.kind === "closed" || frame.kind === "catalog" || child > store.identity.child;
  if (frame.kind === "closed") {
    applyStoreTransition(
      store,
      { kind: "closedCommitted", seq, exitCode: frame.code, isSealed: frame.isSealed },
      at,
    );
  } else if (store.lost === undefined) {
    applyStoreTransition(store, { kind: "frameCommitted", seq, isGap: frame.kind === "gap" }, at);
  }
  syncStoreIdentity(
    store,
    { child, ...(frame.kind === "catalog" && { catalogRev: frame.catalogRev }) },
    { at, isPersisted: shouldPersist },
  );
  store.broker.publish(frame, byteLength);
}

function isBestEffort(store: LiveJournalStore): boolean {
  return store.options.isRequired === false;
}

interface MadeFrame {
  readonly frame: PipeStreamV2Frame;
  readonly bytes: Uint8Array;
}

/** Writes a frame, then publishes it. */
function commitFrame(store: LiveJournalStore, { frame, bytes }: MadeFrame): WriteFailure | undefined {
  const failure = store.options.failAppend?.() ?? writeFrameBytes(store, bytes, frame);
  if (failure === undefined) {
    store.frames.committed(frame, bytes.byteLength);
    noteFrame(store, frame, bytes.byteLength);
  }
  return failure;
}

/** A program that matters more than its record goes on: live readers get the frame, and the next write says so. Gives the frame as they got it. */
function publishUnsaved(store: LiveJournalStore, made: MadeFrame, reason: string): PipeStreamV2Frame {
  const { bytes } = made;
  let { frame } = made;
  if (frame.kind === "closed") {
    // A journal whose end is not on disk is not sealed, whatever all before it was.
    frame = { ...frame, isSealed: false };
  }
  const isFirst = store.lost === undefined;
  store.lost = {
    reason,
    frames: (store.lost?.frames ?? 0) + 1,
    bytes: (store.lost?.bytes ?? 0) + bytes.byteLength,
  };
  applyStoreTransition(store, { kind: "appendFailed", reason, isPersistent: false }, frame.at);
  store.pendingGapDetail = undefined;
  store.frames.seen(frame, bytes.byteLength);
  noteFrame(store, frame, bytes.byteLength);
  if (isFirst) {
    trimToBudget(store, true);
  }
  return frame;
}

function writeOneStoreFrame(
  store: LiveJournalStore,
  body: PipeStreamV2Body,
  options: { readonly child: number; readonly at: number },
): PipeJournalAppendResult {
  const made = frameOf(store, body, options);
  if ("reason" in made) {
    applyStoreTransition(
      store,
      { kind: "appendFailed", reason: made.reason, isPersistent: false },
      options.at,
    );
    return { ok: false, reason: made.reason };
  }
  const { frame } = made;
  // After a loss the next frame in the file has to be the gap that stands for it.
  const failure = store.lost ?? commitFrame(store, made);
  if (failure === undefined) {
    const { catalog } = store.frames.tip;
    // Nothing follows the end, and a catalog has just been written where a file begins with one.
    const mayRoll = frame.kind !== "closed" && frame.kind !== "catalog";
    if (mayRoll && rollWhenFull(store) && catalog !== undefined) {
      // Older files may go, so each one starts with what is needed to read its facts.
      writeOneStoreFrame(store, catalog, { child: catalog.child, at: options.at });
    }
    return { ok: true, frame };
  }
  if (isBestEffort(store)) {
    return { ok: true, frame: publishUnsaved(store, made, failure.reason) };
  }
  applyStoreTransition(
    store,
    {
      kind: "appendFailed",
      reason: failure.reason,
      isPersistent: "isPersistent" in failure && failure.isPersistent,
    },
    options.at,
  );
  return { ok: false, reason: failure.reason };
}

/** Says what the disk did not take, as soon as it takes anything again. */
function recordLoss(store: LiveJournalStore, at: number): void {
  const { lost } = store;
  if (lost === undefined) {
    return;
  }
  const made = frameOf(
    store,
    {
      kind: "gap",
      reason: "append-failed",
      stream: "journal",
      detail: `${lost.frames} frames could not be written: ${lost.reason}`,
      lostBytes: lost.bytes,
    },
    { child: 0, at },
  );
  store.lost = undefined;
  if ("reason" in made || commitFrame(store, made) !== undefined) {
    store.lost = lost;
  }
}

function appendToStore(
  store: LiveJournalStore,
  body: PipeStreamV2Body,
  appendOptions?: { readonly child?: number; readonly at?: number },
): PipeJournalAppendResult {
  const at = appendOptions?.at ?? store.clock();
  if (isTerminalStoreState(store.state) || store.isClosed) {
    return { ok: false, reason: "journal is closed" };
  }
  if (!isAllowedStoreClosedFrame(store, body)) {
    return { ok: false, reason: "closed frame requires validated seal transition" };
  }
  recordLoss(store, at);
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
  // What the disk lacks is settled first: a journal that ends without part of its frames is not sealed.
  recordLoss(store, at);
  if (store.lost !== undefined) {
    applyStoreTransition(store, { kind: "appendFailed", reason: store.lost.reason, isPersistent: true }, at);
  }
  const isSealed =
    store.state.kind === "sealing" && store.state.openDescriptors === 0 && !store.state.isUnhealthy;
  return appendToStore(store, { kind: "closed", code: exitCode, isSealed }, { child: 0, at });
}

export { appendToStore, sealStore };
