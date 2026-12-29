import { advanceConsumerWatermark, applyIdentityPatch } from "../../stream/pipe-identity.policy.ts";
import {
  canAdmitPipeInput,
  isEndedJournal,
  transitionPipeJournal,
} from "../../stream/pipe-journal.machine.ts";
import type {
  PipeJournal,
  PipeJournalListener,
  PipeJournalRecovery,
  PipeJournalSubscription,
} from "../../stream/pipe-journal.port.ts";
import type {
  PipeConsumerWatermark,
  PipeIdentityMapping,
  PipeIdentityPatch,
  PipeJournalState,
  PipeStreamSnapshot,
} from "../../stream/pipe-journal.types.ts";
import type { JournalBroker } from "../../stream/pipe-journal-broker.memory.ts";
import { type JournalPaths, writePrivateJsonAtomic, writingFor } from "./pipe-journal-dir.adapter.ts";
import type { JournalFrames } from "./pipe-journal-frames.adapter.ts";
import { journalSnapshot } from "./pipe-journal-reader.adapter.ts";

interface FileJournalOptions {
  readonly directory: string;
  readonly source?: string;
  readonly seat?: string;
  readonly episode?: string;
  readonly isExisting?: boolean;
  now?(): number;
  /**
   * False when the program matters more than its record: frames that cannot be written still go to live readers, and
   * no frame waits for the disk to have it. The files do at once, and the system puts them on the disk.
   */
  readonly isRequired?: boolean;
  /** How large one file grows before the next is started. */
  readonly segmentBytes?: number;
  /** The bytes this journal may keep, asked when a file is full. Nothing is deleted without it. */
  keptBytes?(isAfterLoss: boolean): Promise<number>;
  /** Why the disk refuses the next frame, for a test. */
  failAppend?(): string | undefined;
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

/** The open store as the journal's port. `write` appends and seals (`pipe-journal-append.adapter.ts`). */
function buildFileJournalFacade(
  store: LiveJournalStore,
  write: Pick<PipeJournal, "append" | "seal">,
): PipeJournal {
  const { frames, watermarks, broker } = store;
  const acknowledge = (consumer: string, seq: number): PipeConsumerWatermark => {
    const updated = advanceConsumerWatermark(watermarks.get(consumer), {
      consumer,
      ackSeq: seq,
      committedSeq: frames.lastSeq,
      at: store.clock(),
    });
    watermarks.set(consumer, updated);
    writePrivateJsonAtomic(
      store.paths.watermarksFile,
      Object.fromEntries(watermarks),
      writingFor(store.options.isRequired !== false),
    );
    return updated;
  };
  return {
    identity: (): PipeIdentityMapping => store.identity,
    health: (): PipeJournalState => store.state,
    canAdmitInput: (): boolean => canAdmitPipeInput(store.state),
    updateIdentity: (patch: PipeIdentityPatch): PipeIdentityMapping =>
      syncStoreIdentity(store, patch, { at: store.clock(), isPersisted: true }),
    descriptorOpened: (): void => applyStoreTransition(store, { kind: "descriptorOpened" }, store.clock()),
    descriptorSettled: (): void => applyStoreTransition(store, { kind: "descriptorSettled" }, store.clock()),
    append: write.append,
    seal: write.seal,
    after: (cursorSeq: number) => frames.after(cursorSeq),
    from: (seq: number) => frames.from(seq),
    snapshotAt: (seq?: number): PipeStreamSnapshot =>
      journalSnapshot(frames, seq, {
        identity: store.identity,
        health: store.state.kind,
        watermarks: Object.fromEntries(watermarks),
      }),
    acknowledge,
    subscribe: (cursorSeq: number, listener: PipeJournalListener): PipeJournalSubscription =>
      broker.subscribe(listener, {
        frames: frames.from(cursorSeq + 1),
        isEnded: isEndedJournal(store.state),
      }),
  };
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
      writePrivateJsonAtomic(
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

export type { FileJournalOptions, LiveJournalStore, OpenedFileJournal };
export { applyStoreTransition, buildFileJournalFacade, syncStoreIdentity };
