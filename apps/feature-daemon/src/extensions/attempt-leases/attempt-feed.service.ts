import {
  ATTEMPT_EVENT_SCHEMA,
  type AttemptEnvelope,
  type AttemptEvidenceRecord,
  ATTEMPT_KEYS as K,
} from "@seatd/protocol/attempt-evidence";
import type { AttemptLeaseRequest } from "@seatd/protocol/attempt-leases";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { IdSource } from "#kernel/id-source.port.ts";
import type { Active, Quarantine } from "./attempt-lease.types.ts";

type Events = Extract<AttemptLeaseRequest, { action: "events" }>;
type Bound = Active | Quarantine;
type Kind = Exclude<AttemptEvidenceRecord["kind"], "terminal">;

interface Stream {
  seq: number;
  endReason: Bound["endReason"];
  isSealed: boolean;
  lostThrough: number;
  lostCursor: number;
  readonly runId: string;
}

interface Entry {
  readonly cursor: number;
  readonly event: AttemptEvidenceRecord;
}

interface FeedOptions {
  readonly ids: IdSource;
  readonly maxEvents: number;
  readonly maxStreams: number;
  fingerprint(id: string): string;
}

const MAX_ADMISSIONS = 65_536;
const PAGE_BYTES = 196_608;
const PAGE_LIMIT = 256;

function coverage(stream: Stream): "lost" | "interrupted" | "complete" {
  if (stream.lostThrough !== 0) {
    return "lost";
  }
  if (stream.endReason === "restart") {
    return "interrupted";
  }
  return "complete";
}

function pageOf(entries: readonly Entry[], request: Events, status: string): JsonObject {
  const limit = request.limit ?? PAGE_LIMIT;
  let nextCursor = request.cursor ?? 0;
  let nextSeq = request.afterSeq ?? 0;
  let bytes = 0;
  let hasMore = false;
  const events: AttemptEvidenceRecord[] = [];
  for (const { cursor, event } of entries) {
    if (
      (request.episodeId === undefined || event.episode_id === request.episodeId) &&
      cursor > (request.cursor ?? 0) &&
      event.seq > (request.afterSeq ?? 0)
    ) {
      // All operational fields are ASCII.
      bytes += JSON.stringify(event).length + 1;
      if (bytes > PAGE_BYTES || events.length >= limit) {
        hasMore = true;
        break;
      }
      nextCursor = cursor;
      nextSeq = event.seq;
      events.push(event);
    }
  }
  return { status, events, nextCursor, nextSeq, hasMore };
}

type Status = "ok" | "closed" | "lost" | "revoked";

function outside(value: number, lower: number, upper: number): boolean {
  return value < lower || value > upper;
}

/** Each daemon epoch owns one bounded feed. No evidence is stored in the authority database. */
export class AttemptFeed {
  readonly producerEpoch: string;
  readonly listeners = new Map<() => void, string | undefined>();
  readonly #options: FeedOptions;
  readonly #streams = new Map<string, Stream>();
  // Admission marks survive eviction but not restart. Exhaustion refuses new attempts rather than recycling IDs.
  readonly #admitted = new Set<string>();
  readonly #withdrawn = new Set<string>();
  #entries: Entry[] = [];
  #cursor = 0;
  #lostCursor = 0;

  constructor(options: FeedOptions) {
    this.#options = options;
    this.producerEpoch = options.ids.uuid();
  }

  wake(episodeId?: string): void {
    for (const [notify, episode] of this.listeners) {
      if (episodeId === undefined || episode === undefined || episode === episodeId) {
        notify();
      }
    }
  }

  #makeSpace(): void {
    if (this.#entries.length < this.#options.maxEvents) {
      return;
    }
    const removed = this.#entries.shift();
    if (removed !== undefined) {
      this.#lostCursor = Math.max(this.#lostCursor, removed.cursor);
      const stream = this.#streams.get(removed.event.episode_id);
      if (stream !== undefined) {
        stream.lostThrough = removed.event.seq;
        stream.lostCursor = removed.cursor;
      }
    }
  }

  #evictSealed(): void {
    for (const [id, stream] of this.#streams) {
      if (stream.isSealed) {
        for (const entry of this.#entries) {
          if (entry.event.episode_id === id) {
            this.#lostCursor = Math.max(this.#lostCursor, entry.cursor);
          }
        }
        this.#entries = this.#entries.filter(({ event }) => event.episode_id !== id);
        this.#streams.delete(id);
        return;
      }
    }
  }

  canAdmit(id: string): boolean {
    return (
      this.#admitted.size < MAX_ADMISSIONS &&
      !this.hasAdmitted(id) &&
      (this.#streams.size < this.#options.maxStreams ||
        [...this.#streams.values()].some((stream) => stream.isSealed))
    );
  }

  stream(id: string): Readonly<Stream> | undefined {
    return this.#streams.get(id);
  }

  #start(row: Bound): void {
    if (this.#streams.size >= this.#options.maxStreams) {
      this.#evictSealed();
    }
    this.#admitted.add(this.#options.fingerprint(row.episodeId));
    this.#streams.set(row.episodeId, {
      runId: row.runId,
      seq: 0,
      endReason: null,
      isSealed: false,
      lostThrough: 0,
      lostCursor: 0,
    });
  }

  #envelope(episodeId: string, stream: Stream): AttemptEnvelope {
    stream.seq += 1;
    return {
      schema: ATTEMPT_EVENT_SCHEMA,
      [K.event]: this.#options.ids.uuid(),
      [K.epoch]: this.producerEpoch,
      [K.episode]: episodeId,
      [K.run]: stream.runId,
      seq: stream.seq,
    };
  }

  #append(event: AttemptEvidenceRecord): void {
    this.#cursor += 1;
    this.#entries.push({ cursor: this.#cursor, event });
    this.wake(event.episode_id);
  }

  seal(episodeId: string): void {
    const stream = this.#streams.get(episodeId);
    if (stream === undefined || stream.isSealed || stream.endReason === null) {
      return;
    }
    // Evict before deciding coverage: even the terminal can displace its own prefix.
    this.#makeSpace();
    stream.isSealed = true;
    this.#append({
      ...this.#envelope(episodeId, stream),
      kind: "terminal",
      coverage: coverage(stream),
      [K.last]: stream.seq,
      [K.leases]: 1,
      [K.ends]: 1,
    });
  }

  publish(row: Bound, kind: Kind): void {
    if (kind === "reserved") {
      this.#start(row);
    }
    const stream = this.#streams.get(row.episodeId);
    if (stream === undefined || stream.isSealed) {
      return;
    }
    this.#makeSpace();
    let reason: Bound["endReason"] = null;
    if (kind === "ended") {
      stream.endReason = row.endReason;
      reason = row.endReason;
    }
    this.#append({
      ...this.#envelope(row.episodeId, stream),
      kind,
      [K.environment]: row.environmentId,
      [K.lease]: row.leaseId,
      generation: row.generation,
      fence: row.fence,
      [K.expiry]: row.expiresAtMs,
      [K.ready]: kind === "reserved" || kind === "reset",
      [K.reason]: reason,
    });
    if (kind === "reset") {
      this.seal(row.episodeId);
    }
  }

  hasAdmitted(id: string): boolean {
    return this.#admitted.has(this.#options.fingerprint(id));
  }

  // Recovered authority may need a mark in this epoch, but never a new observation stream.
  canWithdraw(id: string, hasBinding: boolean): boolean {
    return this.hasAdmitted(id) || (hasBinding && this.#admitted.size < MAX_ADMISSIONS);
  }

  get withdrawals(): number {
    return this.#withdrawn.size;
  }

  isWithdrawn(id: string): boolean {
    return this.#withdrawn.has(this.#options.fingerprint(id));
  }

  withdraw(episodeId: string): void {
    const mark = this.#options.fingerprint(episodeId);
    if (!this.#withdrawn.has(mark)) {
      this.#admitted.add(mark);
      this.#withdrawn.add(mark);
      this.#streams.delete(episodeId);
      this.#entries = this.#entries.filter(({ event }) => event.episode_id !== episodeId);
      this.wake(episodeId);
    }
  }

  #status(request: Events): Status {
    const { episodeId, cursor, afterSeq } = request;
    if (episodeId === undefined) {
      if (outside(cursor ?? 0, this.#lostCursor, this.#cursor)) {
        return "lost";
      }
      return "ok";
    }
    if (this.isWithdrawn(episodeId)) {
      return "revoked";
    }
    const stream = this.#streams.get(episodeId);
    if (
      stream === undefined ||
      (cursor !== undefined && outside(cursor, stream.lostCursor, this.#cursor)) ||
      (cursor === undefined && outside(afterSeq ?? 0, stream.lostThrough, stream.seq))
    ) {
      return "lost";
    }
    if (stream.isSealed) {
      return "closed";
    }
    return "ok";
  }

  page(request: Events): JsonObject {
    return { producerEpoch: this.producerEpoch, ...pageOf(this.#entries, request, this.#status(request)) };
  }

  shutdown(): void {
    for (const id of this.#streams.keys()) {
      this.seal(id);
    }
    this.wake();
  }
}
