import {
  ATTEMPT_LEASES_CAPABILITY,
  ATTEMPT_LEASES_VERB,
  type AttemptLeaseRequest,
  parseAttemptLease,
} from "@seatd/protocol/attempt-leases";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import type { TimerId } from "#kernel/clock.port.ts";
import type { Principal } from "#kernel/principal.ts";
import { formatSeatId } from "#kernel/seat-id.ts";
import type {
  ExtensionCall,
  ExtensionVerb,
  ExtensionWaits,
  VerbExtension,
} from "#server/verb-extension.port.ts";
import {
  AttemptAuthority,
  denied,
  type Options,
  type Reply,
  type Rows,
  type Transaction,
} from "./attempt-authority.service.ts";
import { endLease } from "./attempt-lease.machine.ts";
import type { Active, EndReason } from "./attempt-lease.types.ts";
import type { AttemptLeaseStore } from "./attempt-lease-store.port.ts";

type Events = Extract<AttemptLeaseRequest, { action: "events" }>;
const unavailable = (): Reply => err({ code: "BACKEND_DENIED", reason: "attempt lease store unavailable" });

class Runtime implements Disposable {
  readonly #authority: AttemptAuthority;
  #store: AttemptLeaseStore | undefined;
  #timer: TimerId | undefined;
  #changeTimer: TimerId | undefined;
  #phase: "running" | "stopped" | "failed" = "running";

  constructor(options: Options) {
    this.#authority = new AttemptAuthority(options, () => {
      // Coalesce intermediate registry states during replacement. Every RPC also sweeps synchronously.
      this.#changeTimer ??= options.clock.setTimer(0, () => this.#refresh());
    });
  }

  #clearTimers(): void {
    const { clock } = this.#authority.options;
    if (this.#timer !== undefined) {
      clock.clearTimer(this.#timer);
      this.#timer = undefined;
    }
    if (this.#changeTimer !== undefined) {
      clock.clearTimer(this.#changeTimer);
      this.#changeTimer = undefined;
    }
  }

  #detach(): void {
    this.#clearTimers();
    this.#authority.detach();
  }

  #interruption(row: Active, now: number): EndReason | undefined {
    const { clock, seats } = this.#authority.options;
    const owner = this.#authority.owners.get(row.environmentId);
    if (owner === undefined || this.#phase === "stopped") {
      return "restart";
    }
    if (now >= row.expiresAtMs || clock.monotonicMs() >= owner.deadline) {
      return "expired";
    }
    const current = seats.liveRun(owner.seat);
    if (current === undefined) {
      return "interrupted";
    }
    if (formatSeatId(current) !== row.generation) {
      return "replaced";
    }
    return undefined;
  }

  #sweep(tx: Transaction, isRecovery: boolean): void {
    for (const row of tx.rows.values()) {
      if (row.state === "leased") {
        const reason = this.#interruption(row, tx.now);
        if (reason !== undefined) {
          const next = endLease(row, reason);
          tx.rows.set(row.environmentId, next);
          if (!isRecovery) {
            tx.after.push(() => this.#authority.ended(next));
          }
        }
      }
    }
  }

  #refresh(): void {
    if (this.#phase === "running") {
      this.execute();
    }
  }

  #schedule(rows: Rows): void {
    const { clock } = this.#authority.options;
    this.#clearTimers();
    let delay = Number.POSITIVE_INFINITY;
    for (const row of rows.values()) {
      const owner = this.#authority.owners.get(row.environmentId);
      if (row.state === "leased" && owner !== undefined) {
        delay = Math.min(delay, row.expiresAtMs - clock.now(), owner.deadline - clock.monotonicMs());
      }
    }
    if (Number.isFinite(delay)) {
      this.#timer = clock.setTimer(Math.max(0, Math.ceil(delay)), () => this.#refresh());
    }
  }

  execute(request?: AttemptLeaseRequest): Reply {
    if (this.#phase === "failed") {
      return unavailable();
    }
    if (this.#phase === "stopped" && request !== undefined) {
      return denied();
    }
    const { options } = this.#authority;
    try {
      const isRecovery = this.#store === undefined;
      this.#store ??= options.store();
      const result = this.#store.transaction((rows) => {
        const tx: Transaction = { rows, now: options.clock.now(), after: [] };
        this.#sweep(tx, isRecovery);
        let answer: () => Reply = () => ok({});
        if (request !== undefined) {
          answer = this.#authority.decide(tx, request);
        }
        return { tx, answer };
      });
      for (const commit of result.tx.after) {
        commit();
      }
      this.#schedule(result.tx.rows);
      return result.answer();
    } catch (error) {
      // Losing the backing file must never create a second fence lineage, even on a later call.
      this.#phase = "failed";
      this.#detach();
      const { feed } = this.#authority;
      if (request?.action === "withdraw" && feed.hasAdmitted(request.episodeId)) {
        feed.withdraw(request.episodeId);
      }
      if (error instanceof Error) {
        return unavailable();
      }
      return denied();
    }
  }

  async waitForEvents(request: Events, waits: ExtensionWaits): Promise<Reply> {
    const initial = this.execute(request);
    if (
      !initial.ok ||
      initial.value.status !== "ok" ||
      !Array.isArray(initial.value.events) ||
      initial.value.events.length > 0
    ) {
      return initial;
    }
    // Queue a notification, not a reply: withdraw can win after a wake but before delivery.
    const { feed } = this.#authority;
    const { withdrawals } = feed;
    const change = Promise.withResolvers<void>();
    feed.listeners.set(change.resolve, request.episodeId);
    try {
      const ending = await Promise.race([change.promise, waits.ended()]);
      if (ending === "dropped" || ending === "quiesced") {
        return initial;
      }
      if (request.episodeId === undefined && withdrawals !== feed.withdrawals) {
        return ok({ ...initial.value, status: "revoked" });
      }
      return this.#afterWait(request);
    } finally {
      feed.listeners.delete(change.resolve);
    }
  }

  #afterWait(request: Events): Reply {
    if (this.#phase === "failed") {
      return unavailable();
    }
    if (this.#phase === "stopped") {
      return ok(this.#authority.feed.page(request));
    }
    return this.execute(request);
  }

  shutdown(): void {
    if (this.#phase !== "running") {
      return;
    }
    this.#phase = "stopped";
    if (this.#store !== undefined) {
      const result = this.execute();
      if (result.ok) {
        this.#authority.feed.shutdown();
      }
      this.#detach();
    }
  }

  [Symbol.dispose](): void {
    this.#phase = "stopped";
    this.#detach();
    this.#store?.[Symbol.dispose]();
  }
}

export function createAttemptLeases(options: Options): VerbExtension & Disposable {
  const runtime = new Runtime(options);
  const verb: ExtensionVerb = {
    access: { callers: "hostOnly", attach: "never", mode: "admin", targetRelations: ["host"] },
    targetOf: () => undefined,
    parse(args: JsonObject | undefined): Result<ExtensionCall, string> {
      const parsed = parseAttemptLease(args);
      if (!parsed.ok) {
        return err(parsed.error.reason);
      }
      const request = parsed.value;
      if (request.action === "events" && (request.timeoutMs ?? 0) > 0) {
        return ok({
          wait: (_caller: Principal, waits: ExtensionWaits) => runtime.waitForEvents(request, waits),
        });
      }
      return ok({ run: () => runtime.execute(request) });
    },
  };
  return {
    capabilities: [ATTEMPT_LEASES_CAPABILITY],
    verbs: new Map([[ATTEMPT_LEASES_VERB, verb]]),
    shutdown: () => runtime.shutdown(),
    [Symbol.dispose](): void {
      runtime[Symbol.dispose]();
    },
  };
}
