import type { PipeStreamV2Body, PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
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
  readonly committedSeq: number;
  readonly truncatedBytes: number;
  readonly gapFrame: PipeStreamV2Frame | undefined;
}

type PipeJournalReadRequest =
  | { readonly kind: "range"; readonly fromSeq: number; readonly toSeq: number }
  | {
      readonly kind: "after";
      readonly cursorSeq: number;
      readonly maxPendingFrames?: number;
      readonly maxPendingBytes?: number;
    }
  | {
      readonly kind: "snapshot";
      readonly seq?: number;
      readonly maxPendingFrames?: number;
      readonly maxPendingBytes?: number;
    };

interface PipeJournalListener {
  onSnapshot?(snapshot: PipeStreamSnapshot): void;
  /** Returns `false` when the reader cannot accept immediately (triggers slow-reader queue accounting). */
  onFrame(frame: PipeStreamV2Frame): boolean;
  onCutOff?(reason: string, lastDeliveredSeq: number): void;
  onEnd?(): void;
}

interface PipeJournalSubscription {
  readonly id: string;
  readonly isActive: boolean;
  readonly lastDeliveredSeq: number;
  unsubscribe(): void;
}

interface PipeJournalReadOnly {
  identity(): PipeIdentityMapping;
  health(): PipeJournalState;
  range(fromSeq: number, toSeq: number): readonly PipeStreamV2Frame[];
  after(cursorSeq: number, options?: { readonly limit?: number }): readonly PipeStreamV2Frame[];
  /** Kept frames from a sequence on, each read when it is asked for. Ends once nothing later is recorded. */
  from(seq: number): Iterable<PipeStreamV2Frame>;
  snapshotAt(seq?: number): PipeStreamSnapshot;
  watermarkOf(consumer: string): PipeConsumerWatermark | undefined;
}

interface PipeJournal extends PipeJournalReadOnly {
  canAdmitInput(): boolean;
  updateIdentity(patch: PipeIdentityPatch, options?: { readonly at?: number }): PipeIdentityMapping;
  descriptorOpened(): void;
  descriptorSettled(): void;
  append(
    body: PipeStreamV2Body,
    options?: { readonly child?: number; readonly at?: number },
  ): PipeJournalAppendResult;
  seal(exitCode: number, options?: { readonly at?: number }): PipeJournalAppendResult;
  acknowledge(consumer: string, seq: number, options?: { readonly at?: number }): PipeConsumerWatermark;
  subscribe(request: PipeJournalReadRequest, listener: PipeJournalListener): PipeJournalSubscription;
  subscriberCount(): number;
}

export type {
  PipeJournal,
  PipeJournalAppendResult,
  PipeJournalListener,
  PipeJournalReadOnly,
  PipeJournalReadRequest,
  PipeJournalRecovery,
  PipeJournalSubscription,
};
