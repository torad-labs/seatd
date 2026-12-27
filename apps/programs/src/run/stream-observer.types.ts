import type { StreamCapability } from "@seatd/program/capabilities";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { Limit } from "./endpoint-wait.adapter.ts";

interface StreamCursorRecord {
  readonly run: string;
  readonly capId: string;
  readonly source: string;
  readonly watch?: string;
  readonly cursor: number;
  /** In observation order, acknowledged only through the committed prefix. */
  readonly channelReadIds?: readonly string[];
}

interface ChannelRead {
  readonly id: string;
  readonly channel: string;
  readonly cursor: number;
}

interface StreamCursorStore {
  pendingChannelReads(run: string, capId: string): readonly ChannelRead[];
  beginChannelRead(options: { run: string; capId: string; read: ChannelRead }): void;
  finishChannelRead(id: string): void;
  readStreamCursor(run: string, capId: string): StreamCursorRecord | undefined;
  saveStreamCursor(record: StreamCursorRecord): void;
}

type StreamObservation =
  | {
      readonly kind: "event";
      readonly capId: string;
      readonly source: string;
      readonly cursor: number;
      readonly watch?: string;
      readonly eventKind: string;
      readonly payload: JsonObject;
    }
  | {
      readonly kind: "gap";
      readonly capId: string;
      readonly source: string;
      readonly eventKind?: string;
      readonly fromCursor: number;
      readonly toCursor: number;
      readonly reason: string;
    };

interface StreamPollBatch {
  readonly observations: readonly StreamObservation[];
  readonly cursorUpdate?: StreamCursorRecord;
}

interface ObserveStreamOptions {
  readonly run: string;
  readonly capability: StreamCapability;
  readonly store: StreamCursorStore;
  readonly limit: Limit;
  readonly rootPid?: number;
  readonly maxEvents?: number;
  /** When false, returns `cursorUpdate` for atomic commit with journal observations instead of saving immediately. */
  readonly shouldAutoSaveCursor?: boolean;
}

export type {
  ChannelRead,
  ObserveStreamOptions,
  StreamCursorRecord,
  StreamCursorStore,
  StreamObservation,
  StreamPollBatch,
};
