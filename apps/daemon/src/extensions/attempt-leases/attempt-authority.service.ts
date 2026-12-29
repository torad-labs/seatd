import { ATTEMPT_LEASE_MAX_RENEWALS } from "@seatd/protocol/attempt-evidence";
import type { AttemptLeaseRequest } from "@seatd/protocol/attempt-leases";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { err, ok, type ParseResult } from "@seatd/protocol/protocol-result";
import { isSeatEpisodeId } from "@seatd/protocol/seat-episode-id";
import type { Clock } from "#kernel/clock.port.ts";
import type { IdSource } from "#kernel/id-source.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import { formatSeatId } from "#kernel/seat-id.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { FeatureServices } from "#server/feature-ports.port.ts";
import { AttemptFeed } from "./attempt-feed.service.ts";
import { type Change, endLease, transitionLease } from "./attempt-lease.machine.ts";
import type { Active, Binding, Environment, Quarantine } from "./attempt-lease.types.ts";
import type { AttemptLeaseStore } from "./attempt-lease-store.port.ts";

type Reserve = Extract<AttemptLeaseRequest, { action: "reserve" }>;
type Mutation = Extract<AttemptLeaseRequest, { leaseId: string }>;
type Reply = ParseResult<JsonObject>;
type ResultAfterCommit = () => Reply;
type Rows = Map<string, Environment>;

interface Options {
  readonly clock: Clock;
  readonly ids: IdSource;
  readonly logger: Logger;
  readonly seats: Pick<FeatureServices["seats"], "liveRun" | "seatOf">;
  readonly seatChanges: FeatureServices["seatChanges"];
  readonly maxEnvironments?: number;
  readonly maxEvents?: number;
  readonly maxStreams?: number;
  store(): AttemptLeaseStore;
  fingerprint(id: string): string;
}

type Receipt = Binding & { readonly episodeMark: string };

interface Owner {
  readonly seat: SeatName;
  readonly renewals: Map<string, number>;
  readonly deadline: number;
  readonly count: number;
  unwatch(): void;
}

interface Transaction {
  readonly rows: Rows;
  readonly now: number;
  readonly after: (() => void)[];
}

const CAPACITY = 1024;
const EVENT_WINDOW = 8192;
const STREAM_WINDOW = 2048;
const INSPECT_LIMIT = 256;
const denied = (): Reply => err({ code: "BACKEND_DENIED", reason: "attempt lease refused" });

function inspect(rows: Rows, request: Extract<AttemptLeaseRequest, { action: "inspect" }>): JsonObject {
  const matches = [...rows.values()].filter(
    (row) =>
      (request.environmentId === undefined || request.environmentId === row.environmentId) &&
      (request.episodeId === undefined || (row.state !== "available" && row.episodeId === request.episodeId)),
  );
  return {
    environments: matches.slice(0, INSPECT_LIMIT).map((row) => ({ ...row })),
    hasMore: matches.length > INSPECT_LIMIT,
  };
}

function byEpisode(rows: Rows, id: string): Active | Quarantine | undefined {
  for (const row of rows.values()) {
    if (row.state !== "available" && row.episodeId === id) {
      return row;
    }
  }
  return undefined;
}

function mutation(request: Mutation, owner: Owner | undefined, now: number): Change {
  if (request.action !== "renew") {
    return request;
  }
  let previous: number | undefined;
  if (request.requestId !== undefined) {
    previous = owner?.renewals.get(request.requestId);
  }
  return {
    ...request,
    expiresAtMs: now + request.ttlMs,
    previous,
    canRenew: owner !== undefined && owner.count < ATTEMPT_LEASE_MAX_RENEWALS,
  };
}

/** Decisions stage writes and defer every observable effect until the transaction commits. */
class AttemptAuthority {
  readonly options: Options;
  readonly owners = new Map<string, Owner>();
  readonly #receipts = new Map<string, Receipt>();
  readonly feed: AttemptFeed;
  readonly #changed: () => void;

  constructor(options: Options, changed: () => void) {
    this.options = options;
    this.#changed = changed;
    this.feed = new AttemptFeed({
      ids: options.ids,
      fingerprint: options.fingerprint,
      maxEvents: options.maxEvents ?? EVENT_WINDOW,
      maxStreams: options.maxStreams ?? STREAM_WINDOW,
    });
  }

  detach(): void {
    for (const owner of this.owners.values()) {
      owner.unwatch();
    }
    this.owners.clear();
    this.#receipts.clear();
    this.feed.wake();
  }

  ended(row: Quarantine): void {
    this.owners.get(row.environmentId)?.unwatch();
    this.owners.delete(row.environmentId);
    this.feed.publish(row, "ended");
  }

  #observe(row: Active, seat: SeatName, ttl: number): void {
    const { clock, seatChanges, seats } = this.options;
    this.#receipts.delete(row.environmentId);
    this.owners.set(row.environmentId, {
      seat,
      count: 0,
      deadline: clock.monotonicMs() + ttl,
      renewals: new Map(),
      unwatch: seatChanges.watch(seat, () => {
        const live = seats.liveRun(seat);
        if (live === undefined || formatSeatId(live) !== row.generation) {
          this.#changed();
        }
      }),
    });
    this.feed.publish(row, "reserved");
  }

  #reply(lease: Environment, isReplay: boolean): Reply {
    return ok({ lease: { ...lease }, producerEpoch: this.feed.producerEpoch, idempotentReplay: isReplay });
  }

  #reserve(tx: Transaction, request: Reserve): ResultAfterCommit {
    const target = parseSeatName(request.seat);
    if (!target.ok) {
      return denied;
    }
    const seat = this.options.seats.seatOf(target.value);
    const episode = this.options.seats.liveRun(seat);
    if (episode === undefined) {
      return (): Reply => err({ code: "UNKNOWN_SEAT", reason: "attempt lease requires a live seat" });
    }
    const generation = formatSeatId(episode);
    const { environmentId, episodeId, runId, ttlMs } = request;
    const row = tx.rows.get(environmentId);
    const expiresAtMs = tx.now + ttlMs;
    if (
      !(isSeatEpisodeId(generation) && Number.isSafeInteger(expiresAtMs)) ||
      (row === undefined && tx.rows.size >= (this.options.maxEnvironments ?? CAPACITY))
    ) {
      return denied;
    }
    const leaseId = this.options.ids.uuid();
    const admission = { environmentId, episodeId, runId, generation, expiresAtMs, leaseId };
    const decision = transitionLease(row, { action: "reserve", admission }, tx);
    if (decision?.row.state !== "leased") {
      return denied;
    }
    const next = decision.row;
    if (!decision.isReplay) {
      if (byEpisode(tx.rows, episodeId) !== undefined || !this.feed.canAdmit(episodeId)) {
        return denied;
      }
      tx.rows.set(environmentId, next);
      tx.after.push(() => this.#observe(next, seat, ttlMs));
    }
    return (): Reply => this.#reply(next, decision.isReplay);
  }

  #reset(row: Quarantine): void {
    const { environmentId, episodeId, leaseId, generation, fence } = row;
    if (!this.feed.isWithdrawn(episodeId)) {
      const episodeMark = this.options.fingerprint(episodeId);
      this.#receipts.set(environmentId, { environmentId, episodeMark, leaseId, generation, fence });
      this.feed.publish(row, "reset");
    }
  }

  #renew(next: Active, owner: Owner, request: Extract<Mutation, { action: "renew" }>): void {
    if (request.requestId !== undefined) {
      owner.renewals.set(request.requestId, next.expiresAtMs);
    }
    this.owners.set(next.environmentId, {
      ...owner,
      count: owner.count + 1,
      deadline: this.options.clock.monotonicMs() + request.ttlMs,
    });
    this.feed.publish(next, "renewed");
  }

  #change(tx: Transaction, request: Mutation): ResultAfterCommit {
    const { environmentId } = request;
    const row = tx.rows.get(environmentId);
    const owner = this.owners.get(environmentId);
    const decision = transitionLease(row, mutation(request, owner, tx.now), {
      now: tx.now,
      receipt: this.#receipts.get(environmentId),
    });
    if (decision === undefined) {
      return denied;
    }
    const next = decision.row;
    if (decision.isReplay) {
      return (): Reply => this.#reply(next, true);
    }
    tx.rows.set(environmentId, next);
    tx.after.push(() => {
      if (next.state === "quarantined") {
        this.ended(next);
      } else if (next.state === "available" && row?.state === "quarantined") {
        this.#reset(row);
      } else if (next.state === "leased" && owner !== undefined && request.action === "renew") {
        this.#renew(next, owner, request);
      }
    });
    return (): Reply => this.#reply(next, false);
  }

  #withdraw(tx: Transaction, episodeId: string): ResultAfterCommit {
    const row = byEpisode(tx.rows, episodeId);
    const mark = this.options.fingerprint(episodeId);
    const receipts = [...this.#receipts].filter(([, receipt]) => receipt.episodeMark === mark);
    if (!this.feed.canWithdraw(episodeId, row !== undefined || receipts.length > 0)) {
      return denied;
    }
    const idempotentReplay = this.feed.isWithdrawn(episodeId);
    tx.after.unshift(() => {
      this.feed.withdraw(episodeId);
      for (const [key] of receipts) {
        this.#receipts.delete(key);
      }
    });
    if (row?.state === "leased") {
      const revoked = endLease(row, "revoked");
      tx.rows.set(row.environmentId, revoked);
      tx.after.push(() => this.ended(revoked));
    }
    return (): Reply => ok({ producerEpoch: this.feed.producerEpoch, status: "revoked", idempotentReplay });
  }

  decide(tx: Transaction, request: AttemptLeaseRequest): ResultAfterCommit {
    const { feed } = this;
    const { producerEpoch } = feed;
    switch (request.action) {
      case "reserve":
        return this.#reserve(tx, request);
      case "renew":
      case "release":
      case "revoke":
      case "reset":
        return this.#change(tx, request);
      case "inspect":
        return (): Reply => ok({ producerEpoch, ...inspect(tx.rows, request) });
      case "events":
        return (): Reply => ok(feed.page(request));
      case "close": {
        const stream = feed.stream(request.episodeId);
        if (stream === undefined || byEpisode(tx.rows, request.episodeId)?.state === "leased") {
          return denied;
        }
        const idempotentReplay = stream.isSealed;
        tx.after.push(() => feed.seal(request.episodeId));
        return (): Reply => ok({ producerEpoch, status: "closed", idempotentReplay });
      }
      case "withdraw":
        return this.#withdraw(tx, request.episodeId);
      default:
        return denied;
    }
  }
}

export type { Options, Reply, Rows, Transaction };
export { AttemptAuthority, denied };
