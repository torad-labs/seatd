import type { PipeStreamV2Body, PipeStreamV2Frame } from "@seatd/protocol/pipe-stream.types";
import type {
  PipeConsumerWatermark,
  PipeIdentityMapping,
  PipeIdentityPatch,
  PipeJournalState,
  PipeStreamSnapshot,
} from "./pipe-journal.types.ts";

type PipeJournalAppendResult =
  | { readonly ok: true; readonly frame: PipeStreamV2Frame }
  | { readonly ok: false; readonly reason: string };

interface PipeJournalRecovery {
  readonly truncatedBytes: number;
  readonly gapFrame: PipeStreamV2Frame | undefined;
}

interface PipeJournalListener {
  /** Returns `false` when the reader takes no more: it is given nothing after that, not even the end. */
  onFrame(frame: PipeStreamV2Frame): boolean;
  onEnd?(): void;
}

interface PipeJournalSubscription {
  unsubscribe(): void;
}

interface PipeJournalReadOnly {
  identity(): PipeIdentityMapping;
  health(): PipeJournalState;
  after(cursorSeq: number): readonly PipeStreamV2Frame[];
  /** Kept frames from a sequence on, each read when it is asked for. Ends once nothing later is recorded. */
  from(seq: number): Iterable<PipeStreamV2Frame>;
  snapshotAt(seq?: number): PipeStreamSnapshot;
}

interface PipeJournal extends PipeJournalReadOnly {
  canAdmitInput(): boolean;
  updateIdentity(patch: PipeIdentityPatch): PipeIdentityMapping;
  descriptorOpened(): void;
  descriptorSettled(): void;
  append(
    body: PipeStreamV2Body,
    options?: { readonly child?: number; readonly at?: number },
  ): PipeJournalAppendResult;
  seal(exitCode: number, options?: { readonly at?: number }): PipeJournalAppendResult;
  acknowledge(consumer: string, seq: number): PipeConsumerWatermark;
  /** Gives `listener` every kept frame after `cursorSeq`, then each new one as it is recorded. */
  subscribe(cursorSeq: number, listener: PipeJournalListener): PipeJournalSubscription;
}

export type {
  PipeJournal,
  PipeJournalAppendResult,
  PipeJournalListener,
  PipeJournalReadOnly,
  PipeJournalRecovery,
  PipeJournalSubscription,
};
