import { encodePipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2";
import type { PipeStreamV2Body, PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import {
  advanceConsumerWatermark,
  applyIdentityPatch,
  createIdentityMapping,
} from "./pipe-identity.policy.ts";
import { canAdmitPipeInput, INITIAL_JOURNAL_STATE, transitionPipeJournal } from "./pipe-journal.machine.ts";
import type {
  PipeJournal,
  PipeJournalAppendResult,
  PipeJournalListener,
  PipeJournalReadRequest,
  PipeJournalSubscription,
} from "./pipe-journal.port.ts";
import type {
  PipeConsumerWatermark,
  PipeIdentityMapping,
  PipeIdentityPatch,
  PipeJournalState,
  PipeStreamSnapshot,
} from "./pipe-journal.types.ts";
import { createJournalBroker, type JournalBroker } from "./pipe-journal-broker.memory.ts";
import { projectPipeSnapshot } from "./pipe-snapshot.policy.ts";

interface MemoryJournalOptions {
  readonly source: string;
  readonly seat?: string;
  readonly episode?: string;
  readonly catalogRev?: number;
  now?(): number;
  failAppend?(): { readonly reason: string; readonly isPersistent: boolean } | undefined;
  onUnhealthy?(reason: string): void;
}

interface MemoryStore {
  readonly frames: PipeStreamV2Frame[];
  readonly watermarks: Map<string, PipeConsumerWatermark>;
  readonly broker: JournalBroker;
  readonly options: MemoryJournalOptions;
  clock(): number;
  state: PipeJournalState;
  identity: PipeIdentityMapping;
  pendingGapDetail: string | undefined;
}

function isTerminalState(state: PipeJournalState): boolean {
  return state.kind === "sealed" || state.kind === "closedUnsealed";
}

function syncMemoryIdentity(store: MemoryStore, patch: PipeIdentityPatch, at: number): PipeIdentityMapping {
  store.identity = applyIdentityPatch(store.identity, patch, {
    state: store.state,
    lastSeq: store.frames.length,
    at,
  });
  return store.identity;
}

function applyMemoryTransition(
  store: MemoryStore,
  input: Parameters<typeof transitionPipeJournal>[1],
  at: number,
): void {
  const { state: nextState, effects } = transitionPipeJournal(store.state, input);
  store.state = nextState;
  syncMemoryIdentity(store, {}, at);
  for (const effect of effects) {
    if (effect.kind === "markPipeUnhealthy") {
      store.options.onUnhealthy?.(effect.reason);
    } else if (effect.kind === "recordGap") {
      store.pendingGapDetail = effect.detail;
    }
  }
}

function isAllowedMemoryClosed(store: MemoryStore, body: PipeStreamV2Body): boolean {
  if (body.kind !== "closed") {
    return true;
  }
  if (store.state.kind !== "sealing") {
    return false;
  }
  const canSeal = store.state.openDescriptors === 0 && !store.state.isUnhealthy;
  return body.isSealed === canSeal;
}

function commitMemoryFrame(
  store: MemoryStore,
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
  const validated = encodePipeStreamV2Frame(frame);
  if (!validated.ok) {
    return { ok: false, reason: validated.error.reason };
  }
  store.frames.push(frame);
  if (frame.kind === "closed") {
    applyMemoryTransition(
      store,
      { kind: "closedCommitted", seq, exitCode: frame.code, isSealed: frame.isSealed },
      options.at,
    );
  } else {
    applyMemoryTransition(store, { kind: "frameCommitted", seq, isGap: frame.kind === "gap" }, options.at);
  }
  syncMemoryIdentity(
    store,
    { child: options.child, ...(frame.kind === "catalog" && { catalogRev: frame.catalogRev }) },
    options.at,
  );
  store.broker.publish(frame, validated.value.byteLength);
  return { ok: true, frame };
}

function appendMemoryFrame(
  store: MemoryStore,
  body: PipeStreamV2Body,
  appendOptions?: { readonly child?: number; readonly at?: number },
): PipeJournalAppendResult {
  const at = appendOptions?.at ?? store.clock();
  if (isTerminalState(store.state)) {
    return { ok: false, reason: "journal is already closed" };
  }
  if (!isAllowedMemoryClosed(store, body)) {
    return { ok: false, reason: "closed frame requires validated seal transition" };
  }
  const fault = store.options.failAppend?.();
  if (fault !== undefined) {
    applyMemoryTransition(
      store,
      { kind: "appendFailed", reason: fault.reason, isPersistent: fault.isPersistent },
      at,
    );
    return { ok: false, reason: fault.reason };
  }
  if (store.pendingGapDetail !== undefined && body.kind !== "gap") {
    const detail = store.pendingGapDetail;
    store.pendingGapDetail = undefined;
    commitMemoryFrame(
      store,
      { kind: "gap", reason: "append-failed", stream: "journal", detail },
      { child: 0, at },
    );
  }
  const child = appendOptions?.child ?? store.identity.child;
  return commitMemoryFrame(store, body, { child, at });
}

function rangeOfMemory(store: MemoryStore, fromSeq: number, toSeq: number): readonly PipeStreamV2Frame[] {
  if (fromSeq < 1 || toSeq < fromSeq) {
    return [];
  }
  return store.frames.slice(fromSeq - 1, toSeq);
}

function afterOfMemory(
  store: MemoryStore,
  cursorSeq: number,
  readOptions?: { readonly limit?: number },
): readonly PipeStreamV2Frame[] {
  const slice = store.frames.slice(Math.max(0, cursorSeq));
  if (readOptions?.limit !== undefined && readOptions.limit >= 0) {
    return slice.slice(0, readOptions.limit);
  }
  return slice;
}

function snapshotOfMemory(store: MemoryStore, seq?: number): PipeStreamSnapshot {
  let target = store.frames.length;
  if (seq !== undefined) {
    target = Math.max(0, Math.min(seq, store.frames.length));
  }
  return projectPipeSnapshot({
    frames: store.frames,
    atSeq: target,
    isAtTip: target === store.frames.length,
    identity: store.identity,
    health: store.state.kind,
    watermarks: Object.fromEntries(store.watermarks),
  });
}

function sealMemoryJournal(
  store: MemoryStore,
  exitCode: number,
  sealOptions?: { readonly at?: number },
): PipeJournalAppendResult {
  const at = sealOptions?.at ?? store.clock();
  if (isTerminalState(store.state)) {
    return { ok: false, reason: "journal is already closed" };
  }
  if (store.state.kind !== "sealing") {
    applyMemoryTransition(store, { kind: "beginSeal", exitCode }, at);
  }
  const isSealed =
    store.state.kind === "sealing" && store.state.openDescriptors === 0 && !store.state.isUnhealthy;
  return appendMemoryFrame(store, { kind: "closed", code: exitCode, isSealed }, { child: 0, at });
}

function acknowledgeMemoryWatermark(
  store: MemoryStore,
  consumer: string,
  seq: number,
  ackOptions?: { readonly at?: number },
): PipeConsumerWatermark {
  const updated = advanceConsumerWatermark(store.watermarks.get(consumer), {
    consumer,
    ackSeq: seq,
    committedSeq: store.frames.length,
    at: ackOptions?.at ?? store.clock(),
  });
  store.watermarks.set(consumer, updated);
  return updated;
}

/** Real in-memory implementation of `PipeJournal` with unbounded reader count and slow-reader cut-off. */
function createMemoryPipeJournal(options: MemoryJournalOptions): PipeJournal {
  const clock = options.now ?? ((): number => 0);
  const store: MemoryStore = {
    frames: [],
    watermarks: new Map(),
    broker: createJournalBroker("sub"),
    options,
    clock,
    state: INITIAL_JOURNAL_STATE,
    identity: createIdentityMapping({
      source: options.source,
      ...(options.seat !== undefined && { seat: options.seat }),
      ...(options.episode !== undefined && { episode: options.episode }),
      ...(options.catalogRev !== undefined && { catalogRev: options.catalogRev }),
      at: clock(),
    }),
    pendingGapDetail: undefined,
  };

  return {
    identity: (): PipeIdentityMapping => store.identity,
    health: (): PipeJournalState => store.state,
    canAdmitInput: (): boolean => canAdmitPipeInput(store.state),
    updateIdentity: (
      patch: PipeIdentityPatch,
      updateOptions?: { readonly at?: number },
    ): PipeIdentityMapping => syncMemoryIdentity(store, patch, updateOptions?.at ?? clock()),
    descriptorOpened: (): void => applyMemoryTransition(store, { kind: "descriptorOpened" }, clock()),
    descriptorSettled: (): void => applyMemoryTransition(store, { kind: "descriptorSettled" }, clock()),
    append: (body: PipeStreamV2Body, appendOptions?: { readonly child?: number; readonly at?: number }) =>
      appendMemoryFrame(store, body, appendOptions),
    seal: (exitCode: number, sealOptions?: { readonly at?: number }) =>
      sealMemoryJournal(store, exitCode, sealOptions),
    range: (fromSeq: number, toSeq: number) => rangeOfMemory(store, fromSeq, toSeq),
    after: (cursorSeq: number, readOptions?: { readonly limit?: number }) =>
      afterOfMemory(store, cursorSeq, readOptions),
    from: (seq: number) => afterOfMemory(store, seq - 1),
    snapshotAt: (seq?: number) => snapshotOfMemory(store, seq),
    acknowledge: (consumer: string, seq: number, ackOptions?: { readonly at?: number }) =>
      acknowledgeMemoryWatermark(store, consumer, seq, ackOptions),
    watermarkOf: (consumer: string): PipeConsumerWatermark | undefined => store.watermarks.get(consumer),
    subscribe: (request: PipeJournalReadRequest, listener: PipeJournalListener): PipeJournalSubscription =>
      store.broker.subscribe(request, listener, {
        isClosed: isTerminalState(store.state),
        range: (fromSeq: number, toSeq: number) => rangeOfMemory(store, fromSeq, toSeq),
        after: (cursorSeq: number) => afterOfMemory(store, cursorSeq),
        snapshotAt: (seq?: number) => snapshotOfMemory(store, seq),
      }),
    subscriberCount: (): number => store.broker.count(),
  };
}

export type { MemoryJournalOptions };
export { createMemoryPipeJournal };
