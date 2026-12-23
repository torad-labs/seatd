import { encodePipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import type {
  PipeJournalListener,
  PipeJournalReadRequest,
  PipeJournalSubscription,
} from "./pipe-journal.port.ts";
import type { PipeStreamSnapshot } from "./pipe-journal.types.ts";

const DEFAULT_MAX_PENDING_FRAMES = 1024;
const DEFAULT_MAX_PENDING_BYTES = 262_144;

interface QueuedFrame {
  readonly frame: PipeStreamV2Frame;
  readonly byteLength: number;
}

interface SubscriberEntry {
  readonly id: string;
  readonly listener: PipeJournalListener;
  readonly maxPendingFrames: number;
  readonly maxPendingBytes: number;
  readonly backlog: QueuedFrame[];
  isActive: boolean;
  lastDeliveredSeq: number;
  pendingFrames: number;
  pendingBytes: number;
}

interface ReplaySourceOptions {
  readonly isClosed: boolean;
  range(fromSeq: number, toSeq: number): readonly PipeStreamV2Frame[];
  after(cursorSeq: number): Iterable<PipeStreamV2Frame>;
  snapshotAt(seq?: number): PipeStreamSnapshot;
}

interface JournalBroker {
  subscribe(
    request: PipeJournalReadRequest,
    listener: PipeJournalListener,
    source: ReplaySourceOptions,
  ): PipeJournalSubscription;
  publish(frame: PipeStreamV2Frame, byteLength?: number): void;
  count(): number;
}

function frameByteLengthOf(frame: PipeStreamV2Frame, provided?: number): number {
  if (provided !== undefined) {
    return provided;
  }
  const encoded = encodePipeStreamV2Frame(frame);
  if (encoded.ok) {
    return encoded.value.byteLength;
  }
  return 0;
}

function drainBacklog(entry: SubscriberEntry): boolean {
  while (entry.backlog.length > 0) {
    const [head] = entry.backlog;
    if (head === undefined || !entry.listener.onFrame(head.frame)) {
      return false;
    }
    entry.backlog.shift();
    entry.lastDeliveredSeq = head.frame.seq;
    entry.pendingFrames -= 1;
    entry.pendingBytes -= head.byteLength;
  }
  return true;
}

function deliverToEntry(entry: SubscriberEntry, frame: PipeStreamV2Frame, byteLength: number): boolean {
  if (!entry.isActive) {
    return false;
  }
  if (drainBacklog(entry) && entry.listener.onFrame(frame)) {
    entry.lastDeliveredSeq = frame.seq;
    return true;
  }
  entry.backlog.push({ frame, byteLength });
  entry.pendingFrames += 1;
  entry.pendingBytes += byteLength;
  // One frame may be larger than the bound by itself. Only what has built up behind it says the reader is slow.
  const isOverBytes = entry.pendingFrames > 1 && entry.pendingBytes > entry.maxPendingBytes;
  if (entry.pendingFrames > entry.maxPendingFrames || isOverBytes) {
    entry.backlog.length = 0;
    entry.isActive = false;
    entry.listener.onCutOff?.("reader fell behind pending bound", entry.lastDeliveredSeq);
    return false;
  }
  return true;
}

function finishReader(entry: SubscriberEntry): void {
  entry.isActive = false;
  if (entry.backlog.length > 0) {
    entry.listener.onCutOff?.("reader has pending frames at end", entry.lastDeliveredSeq);
    return;
  }
  entry.listener.onEnd?.();
}

function pendingLimitsOf(request: PipeJournalReadRequest): {
  readonly maxPendingFrames: number;
  readonly maxPendingBytes: number;
} {
  if (request.kind === "range") {
    return { maxPendingFrames: DEFAULT_MAX_PENDING_FRAMES, maxPendingBytes: DEFAULT_MAX_PENDING_BYTES };
  }
  return {
    maxPendingFrames: request.maxPendingFrames ?? DEFAULT_MAX_PENDING_FRAMES,
    maxPendingBytes: request.maxPendingBytes ?? DEFAULT_MAX_PENDING_BYTES,
  };
}

function replayFor(
  request: PipeJournalReadRequest,
  listener: PipeJournalListener,
  entry: SubscriberEntry,
  source: ReplaySourceOptions,
): Iterable<PipeStreamV2Frame> {
  if (request.kind === "range") {
    return source.range(request.fromSeq, request.toSeq);
  }
  if (request.kind === "snapshot") {
    const snap = source.snapshotAt(request.seq);
    listener.onSnapshot?.(snap);
    entry.lastDeliveredSeq = snap.atSeq;
    return source.after(snap.atSeq);
  }
  const cursor = Math.max(0, request.cursorSeq);
  entry.lastDeliveredSeq = cursor;
  return source.after(cursor);
}

function subscriptionHandleFor(
  entry: SubscriberEntry,
  subscribers: Map<string, SubscriberEntry>,
): PipeJournalSubscription {
  return {
    id: entry.id,
    get isActive(): boolean {
      return entry.isActive;
    },
    get lastDeliveredSeq(): number {
      return entry.lastDeliveredSeq;
    },
    unsubscribe(): void {
      entry.isActive = false;
      subscribers.delete(entry.id);
    },
  };
}

/** Shared unbounded subscriber broker with per-reader pending bounds and cursor-based cut-off. */
function createJournalBroker(prefix: string): JournalBroker {
  const subscribers = new Map<string, SubscriberEntry>();
  let nextId = 0;

  function subscribe(
    request: PipeJournalReadRequest,
    listener: PipeJournalListener,
    source: ReplaySourceOptions,
  ): PipeJournalSubscription {
    nextId += 1;
    const id = `${prefix}-${nextId}`;
    const limits = pendingLimitsOf(request);
    const entry: SubscriberEntry = {
      id,
      listener,
      maxPendingFrames: limits.maxPendingFrames,
      maxPendingBytes: limits.maxPendingBytes,
      backlog: [],
      isActive: true,
      lastDeliveredSeq: 0,
      pendingFrames: 0,
      pendingBytes: 0,
    };
    const subscription = subscriptionHandleFor(entry, subscribers);
    for (const frame of replayFor(request, listener, entry, source)) {
      if (!deliverToEntry(entry, frame, frameByteLengthOf(frame))) {
        return subscription;
      }
    }
    if (request.kind === "range" || source.isClosed) {
      finishReader(entry);
    } else {
      subscribers.set(id, entry);
    }
    return subscription;
  }

  function publish(frame: PipeStreamV2Frame, byteLength?: number): void {
    const size = frameByteLengthOf(frame, byteLength);
    for (const [id, entry] of subscribers) {
      if (!deliverToEntry(entry, frame, size)) {
        subscribers.delete(id);
      }
    }
    if (frame.kind === "closed") {
      for (const entry of subscribers.values()) {
        finishReader(entry);
      }
      subscribers.clear();
    }
  }

  return { subscribe, publish, count: (): number => subscribers.size };
}

export type { JournalBroker, ReplaySourceOptions };
export { createJournalBroker, DEFAULT_MAX_PENDING_BYTES, DEFAULT_MAX_PENDING_FRAMES };
