import type { ReplayStore } from "./pipe-control-replay.policy.ts";
import type { RelayOptions, RelaySink } from "./pipe-relay.types.ts";

/* What the relay lends the steps that decide its held lines and swap its program (`pipe-relay-control.service.ts`). */

interface RelayControlState extends ReplayStore {
  sink: RelaySink;
  isFirstLineDone: boolean;
  isAtBoundary: boolean;
  hasFirstLine: boolean;
  readonly options: RelayOptions | undefined;
  readonly onError: ((line: string) => void) | undefined;
}

interface RelayControlActions {
  close(): void;
  preparing(line: Uint8Array | undefined): void;
  isClosed(): boolean;
  send(bytes: Uint8Array): Promise<void>;
  sendCaller(bytes: Uint8Array, marker?: Uint8Array): Promise<void>;
  putWaiting(): Promise<void>;
  holdUntil(line: Uint8Array, wait: Promise<unknown>): void;
  /** Takes out of the hold each held line `answers` says it answered, in the order they came. */
  withdrawHeld(answers: (line: string) => boolean): void;
  /** Wakes waiters once the caller's first whole line has reached the program. */
  noteFirstLine(): void;
}

interface RelayControlHost extends ReplayStore, RelayControlActions {
  sink: RelaySink;
  isFirstLineDone: boolean;
  isAtBoundary: boolean;
  hasFirstLine: boolean;
  readonly options: RelayOptions | undefined;
  readonly onError: ((line: string) => void) | undefined;
}

export type { RelayControlActions, RelayControlHost, RelayControlState };
