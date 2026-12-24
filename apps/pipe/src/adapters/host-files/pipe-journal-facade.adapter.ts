import type { PipeStreamV2Body } from "@seatd/protocol/pipe-stream-v2.types";
import { advanceConsumerWatermark, applyIdentityPatch } from "../../stream-v2/pipe-identity.policy.ts";
import { canAdmitPipeInput, transitionPipeJournal } from "../../stream-v2/pipe-journal.machine.ts";
import type {
  PipeJournal,
  PipeJournalAppendResult,
  PipeJournalListener,
  PipeJournalReadRequest,
  PipeJournalRecovery,
  PipeJournalSubscription,
} from "../../stream-v2/pipe-journal.port.ts";
import type {
  PipeConsumerWatermark,
  PipeIdentityMapping,
  PipeIdentityPatch,
  PipeJournalState,
  PipeStreamSnapshot,
} from "../../stream-v2/pipe-journal.types.ts";
import type { JournalBroker } from "../../stream-v2/pipe-journal-broker.memory.ts";
import {
  type JournalPaths,
  type RecordWriting,
  writeIdentityReceiptSync,
  writeWatermarksReceiptSync,
  writingFor,
} from "./pipe-journal-dir.adapter.ts";
import type { JournalFrames } from "./pipe-journal-frames.adapter.ts";
import { journalSnapshot } from "./pipe-journal-reader.adapter.ts";

interface FileJournalOptions {
  readonly directory: string;
  readonly source?: string;
  readonly seat?: string;
  readonly episode?: string;
  readonly catalogRev?: number;
  readonly isExisting?: boolean;
  now?(): number;
  /**
   * False when the program matters more than its record: frames that cannot be written still go to live readers, and
   * it never waits for the disk to have one. The files have it at once, and the system puts them on the disk.
   */
  readonly isRequired?: boolean;
  /** How large one file grows before the next is started. */
  readonly segmentBytes?: number;
  /** The bytes this journal may keep, asked when a file is full. Nothing is deleted without it. */
  keptBytes?(isAfterLoss: boolean): Promise<number>;
  failAppend?(): { readonly reason: string; readonly isPersistent: boolean } | undefined;
  onUnhealthy?(reason: string): void;
}

/** Frames that live readers saw and the disk did not take. */
interface Lost {
  readonly reason: string;
  readonly frames: number;
  readonly bytes: number;
}

interface OpenedFileJournal {
  readonly journal: PipeJournal;
  readonly recovery: PipeJournalRecovery;
  readonly paths: JournalPaths;
  close(): void;
}

interface LiveJournalStore {
  readonly paths: JournalPaths;
  readonly frames: JournalFrames;
  readonly watermarks: Map<string, PipeConsumerWatermark>;
  readonly broker: JournalBroker;
  readonly options: FileJournalOptions;
  clock(): number;
  state: PipeJournalState;
  identity: PipeIdentityMapping;
  fd: number;
  pendingGapDetail: string | undefined;
  lost: Lost | undefined;
  isFdClosed: boolean;
  isClosed: boolean;
  /** Whether the receipt on disk is behind: said once, and written again at the next change. */
  isReceiptStale: boolean;
}

interface JournalFacadeHooks {
  readonly paths: JournalPaths;
  readonly writing: RecordWriting;
  readonly frames: JournalFrames;
  readonly watermarks: Map<string, PipeConsumerWatermark>;
  readonly broker: JournalBroker;
  clock(): number;
  state(): PipeJournalState;
  identity(): PipeIdentityMapping;
  syncIdentity(
    patch: PipeIdentityPatch,
    options: { readonly at: number; readonly isPersisted: boolean },
  ): PipeIdentityMapping;
  descriptorOpened(): void;
  descriptorSettled(): void;
  append(
    body: PipeStreamV2Body,
    options?: { readonly child?: number; readonly at?: number },
  ): PipeJournalAppendResult;
  seal(exitCode: number, options?: { readonly at?: number }): PipeJournalAppendResult;
}

function buildFileJournalFacade(hooks: JournalFacadeHooks): PipeJournal {
  const snapshotOf = (seq?: number): PipeStreamSnapshot =>
    journalSnapshot(hooks.frames, seq, {
      identity: hooks.identity(),
      health: hooks.state().kind,
      watermarks: Object.fromEntries(hooks.watermarks),
    });
  const acknowledge = (
    consumer: string,
    seq: number,
    ackOptions?: { readonly at?: number },
  ): PipeConsumerWatermark => {
    const updated = advanceConsumerWatermark(hooks.watermarks.get(consumer), {
      consumer,
      ackSeq: seq,
      committedSeq: hooks.frames.lastSeq,
      at: ackOptions?.at ?? hooks.clock(),
    });
    hooks.watermarks.set(consumer, updated);
    writeWatermarksReceiptSync(
      hooks.paths.watermarksFile,
      Object.fromEntries(hooks.watermarks),
      hooks.writing,
    );
    return updated;
  };
  return {
    identity: hooks.identity,
    health: hooks.state,
    canAdmitInput: (): boolean => canAdmitPipeInput(hooks.state()),
    updateIdentity: (
      patch: PipeIdentityPatch,
      updateOptions?: { readonly at?: number },
    ): PipeIdentityMapping =>
      hooks.syncIdentity(patch, { at: updateOptions?.at ?? hooks.clock(), isPersisted: true }),
    descriptorOpened: hooks.descriptorOpened,
    descriptorSettled: hooks.descriptorSettled,
    append: hooks.append,
    seal: hooks.seal,
    range: (fromSeq: number, toSeq: number) => hooks.frames.range(fromSeq, toSeq),
    after: (cursorSeq: number, readOptions?: { readonly limit?: number }) =>
      hooks.frames.after(cursorSeq, readOptions?.limit),
    from: (seq: number) => hooks.frames.from(seq),
    snapshotAt: snapshotOf,
    acknowledge,
    watermarkOf: (consumer: string): PipeConsumerWatermark | undefined => hooks.watermarks.get(consumer),
    subscribe: (request: PipeJournalReadRequest, listener: PipeJournalListener): PipeJournalSubscription => {
      const { kind } = hooks.state();
      return hooks.broker.subscribe(request, listener, {
        isClosed: kind === "sealed" || kind === "closedUnsealed",
        range: (fromSeq: number, toSeq: number) => hooks.frames.range(fromSeq, toSeq),
        after: (cursorSeq: number) => hooks.frames.from(cursorSeq + 1),
        snapshotAt: snapshotOf,
      });
    },
    subscriberCount: (): number => hooks.broker.count(),
  };
}

function isTerminalStoreState(state: PipeJournalState): boolean {
  return state.kind === "sealed" || state.kind === "closedUnsealed";
}

function isAllowedStoreClosedFrame(store: LiveJournalStore, body: PipeStreamV2Body): boolean {
  if (body.kind !== "closed") {
    return true;
  }
  if (store.state.kind !== "sealing") {
    return false;
  }
  const canSeal = store.state.openDescriptors === 0 && !store.state.isUnhealthy;
  return body.isSealed === canSeal;
}

function syncStoreIdentity(
  store: LiveJournalStore,
  patch: PipeIdentityPatch,
  options: { readonly at: number; readonly isPersisted: boolean },
): PipeIdentityMapping {
  store.identity = applyIdentityPatch(store.identity, patch, {
    state: store.state,
    lastSeq: store.frames.lastSeq,
    at: options.at,
  });
  if (options.isPersisted) {
    try {
      writeIdentityReceiptSync(
        store.paths.identityFile,
        store.identity,
        writingFor(store.options.isRequired !== false),
      );
      store.isReceiptStale = false;
    } catch (error: unknown) {
      if (error instanceof Error && !store.isReceiptStale) {
        process.stderr.write(`seatd-pipe: could not update identity receipt: ${error.message}\n`);
      }
      store.isReceiptStale = true;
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
    } else if (effect.kind === "recordGap") {
      store.pendingGapDetail = effect.detail;
    }
  }
}

export type { FileJournalOptions, JournalFacadeHooks, LiveJournalStore, OpenedFileJournal };
export {
  applyStoreTransition,
  buildFileJournalFacade,
  isAllowedStoreClosedFrame,
  isTerminalStoreState,
  syncStoreIdentity,
};
