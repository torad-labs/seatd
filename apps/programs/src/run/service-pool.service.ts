import type { ServiceCapability } from "@seatd/program/capabilities";
import { capBinding } from "./cluster-order.policy.ts";
import type { ServiceLive } from "./lifetime.types.ts";

interface ServiceTicketRecord {
  readonly serviceId: string;
  readonly run: string;
  readonly ticketId: string;
  readonly revision: string;
  readonly state: "active" | "queued";
  readonly seq: number;
  readonly capacity: number | null;
}

interface ServiceTicketStore {
  listServiceTickets(serviceId: string): ServiceTicketRecord[];
  saveServiceTicket(record: ServiceTicketRecord): void;
  deleteServiceTicket(serviceId: string, run: string): void;
}

const MAX_DELAY = 2_147_483_647;

interface AdmissionOptions {
  readonly resume?: string;
  readonly signal: AbortSignal;
  readonly deadline: number;
}

function waiterKey(serviceId: string, run: string): string {
  return JSON.stringify([serviceId, run]);
}

function toServiceLive(capability: ServiceCapability, record: ServiceTicketRecord): ServiceLive {
  return {
    kind: "service",
    serviceId: capability.id,
    revision: capability.revision,
    ticketId: record.ticketId,
    binding: capBinding(record.run, capability.id, record.ticketId),
  };
}

/**
 * Shared service admission controller enforcing `capacity` and `queue` across concurrent runs.
 * Stopping or cancelling one client releases only its own ticket without interrupting other active clients.
 */
class ServicePool {
  private readonly store: ServiceTicketStore;
  private readonly waiters = new Map<string, PromiseWithResolvers<ServiceTicketRecord>>();
  private readonly requestLeases = new Set<string>();

  constructor(store: ServiceTicketStore) {
    this.store = store;
  }

  private recordLeaseMode(serviceId: string, run: string, capability: ServiceCapability): void {
    const key = waiterKey(serviceId, run);
    if (capability.lease === "request") {
      this.requestLeases.add(key);
    } else {
      this.requestLeases.delete(key);
    }
  }

  hasActiveOther(serviceId: string, excludingTicketId?: string): boolean {
    return this.store
      .listServiceTickets(serviceId)
      .some((entry) => entry.state === "active" && entry.ticketId !== excludingTicketId);
  }

  canDrainToRevision(serviceId: string, capability: ServiceCapability): boolean {
    if (capability.queue <= 0) {
      return false;
    }
    const existing = this.store.listServiceTickets(serviceId);
    if (existing.some((ticket) => ticket.capacity !== null && ticket.capacity !== capability.capacity)) {
      return false;
    }
    const activeOther = existing.filter(
      (entry) => entry.state === "active" && entry.revision !== capability.revision,
    );
    if (activeOther.length === 0) {
      return false;
    }
    return activeOther.every((entry) => this.requestLeases.has(waiterKey(serviceId, entry.run)));
  }

  acquire(run: string, capability: ServiceCapability, options: AdmissionOptions): Promise<ServiceLive> {
    const existing = this.store.listServiceTickets(capability.id);
    const mine = existing.find((entry) => entry.run === run);
    if (options.signal.aborted || options.deadline <= Date.now()) {
      if (mine?.state === "queued") {
        this.release(capability.id, run, capability.capacity);
      }
      return Promise.reject(options.signal.reason ?? new Error("Shared service admission deadline elapsed"));
    }
    if (
      mine &&
      options.resume !== undefined &&
      (mine.ticketId !== options.resume || mine.revision !== capability.revision)
    ) {
      return Promise.reject(new Error("Shared service ticket changed during reconnection"));
    }
    if (mine?.state === "active") {
      this.recordLeaseMode(capability.id, run, capability);
      return Promise.resolve(toServiceLive(capability, mine));
    }

    return this.admit(run, capability, { existing, mine, options });
  }

  private admit(
    run: string,
    capability: ServiceCapability,
    {
      existing,
      mine,
      options,
    }: {
      existing: readonly ServiceTicketRecord[];
      mine: ServiceTicketRecord | undefined;
      options: AdmissionOptions;
    },
  ): Promise<ServiceLive> {
    const active = existing.filter((entry) => entry.state === "active");
    const queuedCount = existing.filter((entry) => entry.state === "queued").length;
    const nextSeq = existing.reduce((max, entry) => Math.max(max, entry.seq), 0) + 1;
    const ticketId = mine?.ticketId ?? options.resume ?? crypto.randomUUID();

    if (existing.some((ticket) => ticket.capacity !== null && ticket.capacity !== capability.capacity)) {
      return Promise.reject(new Error("Shared service capacity conflicts with existing tickets"));
    }
    const conflictingActive = active.filter((entry) => entry.revision !== capability.revision);
    if (conflictingActive.some((entry) => !this.requestLeases.has(waiterKey(capability.id, entry.run)))) {
      return Promise.reject(
        new Error(`Shared service ${capability.id} has an active lease under a different admission policy`),
      );
    }
    const hasQueuedBarrier = existing.some(
      (entry) =>
        entry.state === "queued" &&
        entry.run !== run &&
        (mine === undefined || entry.seq < mine.seq) &&
        entry.revision !== capability.revision,
    );
    if (conflictingActive.length === 0 && !hasQueuedBarrier && active.length < capability.capacity) {
      const record: ServiceTicketRecord = {
        capacity: capability.capacity,
        serviceId: capability.id,
        run,
        ticketId,
        revision: capability.revision,
        state: "active",
        seq: mine?.seq ?? nextSeq,
      };
      this.recordLeaseMode(capability.id, run, capability);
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
      this.recordLeaseMode(capability.id, run, capability);
      this.store.saveServiceTicket({
        capacity: capability.capacity,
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
    const key = waiterKey(capability.id, run);
    const waiter = this.waiters.get(key) ?? Promise.withResolvers<ServiceTicketRecord>();
    this.waiters.set(key, waiter);

    let timer: ReturnType<typeof setTimeout>;
    const expireAtDeadline = (): void => {
      const remainingMs = options.deadline - Date.now();
      if (remainingMs > 0) {
        timer = setTimeout(expireAtDeadline, Math.min(MAX_DELAY, remainingMs));
      } else if (this.waiters.delete(key)) {
        this.release(capability.id, run, capability.capacity);
        waiter.reject(new Error(`Shared service ${capability.id} queue wait expired`));
      }
    };
    expireAtDeadline();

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
    const key = waiterKey(serviceId, run);
    this.requestLeases.delete(key);
    if (!this.store.listServiceTickets(serviceId).some((ticket) => ticket.run === run)) {
      return;
    }
    this.store.deleteServiceTicket(serviceId, run);
    const waiter = this.waiters.get(key);
    if (waiter !== undefined) {
      this.waiters.delete(key);
      waiter.reject(new Error(`Shared service ${serviceId} ticket withdrawn`));
    }
    this.promoteNext(serviceId, capacity);
  }

  /** A dead provider cannot serve the active tickets. Queued clients have
   * not dispatched, so they retain their FIFO order for the new generation. */
  retireGeneration(serviceId: string, capacity: number, acquiring?: string): void {
    for (const record of this.store.listServiceTickets(serviceId)) {
      if (record.state === "active" && record.ticketId !== acquiring) {
        this.requestLeases.delete(waiterKey(serviceId, record.run));
        this.store.deleteServiceTicket(serviceId, record.run);
      }
    }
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

  private promoteNext(serviceId: string, capacity: number): void {
    const all = this.store.listServiceTickets(serviceId);
    const active = all.filter((entry) => entry.state === "active");
    let activeCount = active.length;
    let activeRevision = active[0]?.revision;
    const queued = all.filter((entry) => entry.state === "queued").toSorted((a, b) => a.seq - b.seq);
    for (const next of queued) {
      if (activeCount >= (next.capacity ?? capacity)) {
        break;
      }
      if (activeRevision !== undefined && next.revision !== activeRevision) {
        break;
      }
      activeRevision ??= next.revision;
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
