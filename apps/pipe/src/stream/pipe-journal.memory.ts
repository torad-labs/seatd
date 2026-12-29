import { encodePipeStreamV2Frame } from "@seatd/protocol/pipe-stream";
import type { PipeStreamV2Body, PipeStreamV2Frame } from "@seatd/protocol/pipe-stream.types";
import {
  advanceConsumerWatermark,
  applyIdentityPatch,
  createIdentityMapping,
} from "./pipe-identity.policy.ts";
import {
  canAdmitPipeInput,
  INITIAL_JOURNAL_STATE,
  isAllowedInJournal,
  isEndedJournal,
  isSealable,
  transitionPipeJournal,
} from "./pipe-journal.machine.ts";
import type {
  PipeJournal,
  PipeJournalAppendResult,
  PipeJournalListener,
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
  failAppend?(): string | undefined;
}

/** When a change that names no time of its own happened. */
const UNDATED = 0;

interface MemoryStore {
  readonly frames: PipeStreamV2Frame[];
  readonly watermarks: Map<string, PipeConsumerWatermark>;
  readonly broker: JournalBroker;
  readonly options: MemoryJournalOptions;
  state: PipeJournalState;
  identity: PipeIdentityMapping;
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
  store.state = transitionPipeJournal(store.state, input).state;
  syncMemoryIdentity(store, {}, at);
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
    applyMemoryTransition(store, { kind: "closedCommitted", isSealed: frame.isSealed }, options.at);
  } else {
    applyMemoryTransition(store, { kind: "frameCommitted", isGap: frame.kind === "gap" }, options.at);
  }
  syncMemoryIdentity(
    store,
    { child: options.child, ...(frame.kind === "catalog" && { catalogRev: frame.catalogRev }) },
    options.at,
  );
  store.broker.publish(frame);
  return { ok: true, frame };
}

function appendMemoryFrame(
  store: MemoryStore,
  body: PipeStreamV2Body,
  appendOptions?: { readonly child?: number; readonly at?: number },
): PipeJournalAppendResult {
  const at = appendOptions?.at ?? UNDATED;
  if (isEndedJournal(store.state)) {
    return { ok: false, reason: "journal is already closed" };
  }
  if (!isAllowedInJournal(store.state, body)) {
    return { ok: false, reason: "closed frame requires validated seal transition" };
  }
  const fault = store.options.failAppend?.();
  if (fault !== undefined) {
    applyMemoryTransition(store, { kind: "appendFailed", reason: fault, isPersistent: true }, at);
    return { ok: false, reason: fault };
  }
  const child = appendOptions?.child ?? store.identity.child;
  return commitMemoryFrame(store, body, { child, at });
}

function afterOfMemory(store: MemoryStore, cursorSeq: number): readonly PipeStreamV2Frame[] {
  return store.frames.slice(Math.max(0, cursorSeq));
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
  const at = sealOptions?.at ?? UNDATED;
  if (isEndedJournal(store.state)) {
    return { ok: false, reason: "journal is already closed" };
  }
  if (store.state.kind !== "sealing") {
    applyMemoryTransition(store, { kind: "beginSeal" }, at);
  }
  return appendMemoryFrame(
    store,
    { kind: "closed", code: exitCode, isSealed: isSealable(store.state) },
    { child: 0, at },
  );
}

function acknowledgeMemoryWatermark(
  store: MemoryStore,
  consumer: string,
  seq: number,
): PipeConsumerWatermark {
  const updated = advanceConsumerWatermark(store.watermarks.get(consumer), {
    consumer,
    ackSeq: seq,
    committedSeq: store.frames.length,
    at: UNDATED,
  });
  store.watermarks.set(consumer, updated);
  return updated;
}

/** Real in-memory implementation of `PipeJournal` with any number of readers. */
function createMemoryPipeJournal(options: MemoryJournalOptions): PipeJournal {
  const store: MemoryStore = {
    frames: [],
    watermarks: new Map(),
    broker: createJournalBroker(),
    options,
    state: INITIAL_JOURNAL_STATE,
    identity: createIdentityMapping({ source: options.source, at: UNDATED }),
  };

  return {
    identity: (): PipeIdentityMapping => store.identity,
    health: (): PipeJournalState => store.state,
    canAdmitInput: (): boolean => canAdmitPipeInput(store.state),
    updateIdentity: (patch: PipeIdentityPatch): PipeIdentityMapping =>
      syncMemoryIdentity(store, patch, UNDATED),
    descriptorOpened: (): void => applyMemoryTransition(store, { kind: "descriptorOpened" }, UNDATED),
    descriptorSettled: (): void => applyMemoryTransition(store, { kind: "descriptorSettled" }, UNDATED),
    append: (body: PipeStreamV2Body, appendOptions?: { readonly child?: number; readonly at?: number }) =>
      appendMemoryFrame(store, body, appendOptions),
    seal: (exitCode: number, sealOptions?: { readonly at?: number }) =>
      sealMemoryJournal(store, exitCode, sealOptions),
    after: (cursorSeq: number) => afterOfMemory(store, cursorSeq),
    from: (seq: number) => afterOfMemory(store, seq - 1),
    snapshotAt: (seq?: number) => snapshotOfMemory(store, seq),
    acknowledge: (consumer: string, seq: number) => acknowledgeMemoryWatermark(store, consumer, seq),
    subscribe: (cursorSeq: number, listener: PipeJournalListener): PipeJournalSubscription =>
      store.broker.subscribe(listener, {
        frames: afterOfMemory(store, cursorSeq),
        isEnded: isEndedJournal(store.state),
      }),
  };
}

export type { MemoryJournalOptions };
export { createMemoryPipeJournal };
