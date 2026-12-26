import type { ServiceCapability } from "@seatd/workflow/capabilities";
import type { Fields } from "@seatd/workflow/reactions";
import type { ServiceLive } from "./lifetime.types.ts";
import type { Binding, Receipt, Request } from "./reactions.policy.ts";
import type { Checker } from "./reactions.service.ts";
import { digest } from "./values.policy.ts";

const APPLICATION_HASH_LENGTH = 12;

interface ServiceTicketRecord {
  readonly serviceId: string;
  readonly run: string;
  readonly ticketId: string;
  readonly revision: string;
  readonly state: "active" | "queued" | "released";
  readonly seq: number;
}

interface ServiceTicketStore {
  listServiceTickets(serviceId: string): ServiceTicketRecord[];
  saveServiceTicket(record: ServiceTicketRecord): void;
  deleteServiceTicket(serviceId: string, run: string): void;
}

function waiterKey(serviceId: string, run: string): string {
  return `${serviceId}:${run}`;
}

function toServiceLive(capability: ServiceCapability, record: ServiceTicketRecord): ServiceLive {
  const binding: Binding = {
    launch: record.ticketId,
    realm: { run: record.run, id: capability.id, revision: 1 },
    child: capability.id,
    generation: 1,
  };
  return {
    kind: "service",
    serviceId: capability.id,
    revision: capability.revision,
    ticketId: record.ticketId,
    binding,
  };
}

/**
 * Shared service admission controller enforcing `capacity` and `queue` across concurrent runs.
 * Stopping or cancelling one client releases only its own ticket without interrupting other active clients.
 */
class ServicePool {
  private readonly store: ServiceTicketStore;
  private readonly waiters = new Map<string, PromiseWithResolvers<ServiceTicketRecord>>();

  constructor(store: ServiceTicketStore) {
    this.store = store;
  }

  acquire(
    run: string,
    capability: ServiceCapability,
    options: { readonly signal: AbortSignal; readonly deadline: number },
  ): Promise<ServiceLive> {
    const existing = this.store.listServiceTickets(capability.id);
    const mine = existing.find((entry) => entry.run === run && entry.state !== "released");
    if (mine?.state === "active") {
      return Promise.resolve(toServiceLive(capability, mine));
    }

    const activeCount = existing.filter((entry) => entry.state === "active").length;
    const queuedCount = existing.filter((entry) => entry.state === "queued").length;
    const nextSeq = existing.reduce((max, entry) => Math.max(max, entry.seq), 0) + 1;
    const ticketId = mine?.ticketId ?? `svc-${capability.id}-${run}-${nextSeq}`;

    if (activeCount < capability.capacity) {
      const record: ServiceTicketRecord = {
        serviceId: capability.id,
        run,
        ticketId,
        revision: capability.revision,
        state: "active",
        seq: mine?.seq ?? nextSeq,
      };
      this.store.saveServiceTicket(record);
      return Promise.resolve(toServiceLive(capability, record));
    }

    if (mine === undefined) {
      if (queuedCount >= capability.queue) {
        return Promise.reject(
          new Error(
            `Shared service ${capability.id} capacity (${capability.capacity}) and queue (${capability.queue}) full`,
          ),
        );
      }
      this.store.saveServiceTicket({
        serviceId: capability.id,
        run,
        ticketId,
        revision: capability.revision,
        state: "queued",
        seq: nextSeq,
      });
    }
    return this.awaitPromotion(run, capability, options);
  }

  private awaitPromotion(
    run: string,
    capability: ServiceCapability,
    options: { readonly signal: AbortSignal; readonly deadline: number },
  ): Promise<ServiceLive> {
    if (options.signal.aborted) {
      this.release(capability.id, run, capability.capacity);
      return Promise.reject(options.signal.reason);
    }
    const key = waiterKey(capability.id, run);
    const waiter = this.waiters.get(key) ?? Promise.withResolvers<ServiceTicketRecord>();
    this.waiters.set(key, waiter);

    const remainingMs = Math.max(1, options.deadline - Date.now());
    const timer = setTimeout(() => {
      if (this.waiters.delete(key)) {
        this.release(capability.id, run, capability.capacity);
        waiter.reject(new Error(`Shared service ${capability.id} queue wait expired`));
      }
    }, remainingMs);

    const onAbort = (): void => {
      if (this.waiters.delete(key)) {
        this.release(capability.id, run, capability.capacity);
        waiter.reject(options.signal.reason);
      }
    };
    options.signal.addEventListener("abort", onAbort, { once: true });

    return waiter.promise
      .then((promoted) => toServiceLive(capability, promoted))
      .finally(() => {
        clearTimeout(timer);
        options.signal.removeEventListener("abort", onAbort);
      });
  }

  release(serviceId: string, run: string, capacity = 1): void {
    this.store.deleteServiceTicket(serviceId, run);
    this.waiters.delete(waiterKey(serviceId, run));
    this.promoteNext(serviceId, capacity);
  }

  activeRuns(serviceId: string): string[] {
    return this.store
      .listServiceTickets(serviceId)
      .filter((entry) => entry.state === "active")
      .map((entry) => entry.run);
  }

  isTicketActive(serviceId: string, run: string, ticketId: string): boolean {
    return this.store
      .listServiceTickets(serviceId)
      .some((entry) => entry.run === run && entry.ticketId === ticketId && entry.state === "active");
  }

  checkerFor(
    capability: ServiceCapability,
    live: ServiceLive,
    options: { readonly run: string; readonly signal: AbortSignal },
  ): Checker {
    const receipts = new Map<string, Receipt>();
    const verifyActive = (): boolean =>
      !options.signal.aborted && this.isTicketActive(capability.id, options.run, live.ticketId);

    const execute = (request: Request): Receipt => {
      if (!verifyActive()) {
        throw new Error(`Shared service ticket ${live.ticketId} is no longer active`);
      }
      const prior = receipts.get(request.operation);
      if (prior !== undefined) {
        return prior;
      }
      const parsed: { subject?: string; arguments?: Fields } = JSON.parse(request.payload);
      const fields: Record<string, Fields[string]> = {
        service: capability.id,
        ticketId: live.ticketId,
        revision: capability.revision,
        ...(parsed.subject !== undefined && { subject: parsed.subject }),
      };
      const receipt: Receipt = {
        request,
        application: `service:${capability.id}:${digest([request.run, request.operation]).slice(0, APPLICATION_HASH_LENGTH)}`,
        outcome: "check.passed",
        fields,
        ...(request.ticket && { served: request.ticket.revision }),
      };
      receipts.set(request.operation, receipt);
      return receipt;
    };

    return {
      current(): Binding | undefined {
        if (!verifyActive()) {
          return undefined;
        }
        return live.binding;
      },
      send(request: Request): Promise<Receipt | undefined> {
        return Promise.resolve(execute(request));
      },
      lookup(request: Request): Promise<Receipt | undefined> {
        return Promise.resolve(receipts.get(request.operation));
      },
    };
  }

  private promoteNext(serviceId: string, capacity: number): void {
    const all = this.store.listServiceTickets(serviceId);
    let activeCount = all.filter((entry) => entry.state === "active").length;
    const queued = all.filter((entry) => entry.state === "queued").toSorted((a, b) => a.seq - b.seq);
    for (const next of queued) {
      if (activeCount >= capacity) {
        break;
      }
      const promoted: ServiceTicketRecord = { ...next, state: "active" };
      this.store.saveServiceTicket(promoted);
      activeCount += 1;
      const key = waiterKey(serviceId, next.run);
      const waiter = this.waiters.get(key);
      if (waiter !== undefined) {
        this.waiters.delete(key);
        waiter.resolve(promoted);
      }
    }
  }
}

export type { ServiceTicketRecord, ServiceTicketStore };
export { ServicePool };
