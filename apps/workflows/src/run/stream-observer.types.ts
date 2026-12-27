import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { StreamCapability } from "@seatd/workflow/capabilities";
import type { Limit } from "./endpoint-wait.adapter.ts";

interface StreamCursorRecord {
  readonly run: string;
  readonly capId: string;
  readonly source: string;
  readonly watch?: string;
  readonly cursor: number;
}

interface StreamCursorStore {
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
  ObserveStreamOptions,
  StreamCursorRecord,
  StreamCursorStore,
  StreamObservation,
  StreamPollBatch,
};
