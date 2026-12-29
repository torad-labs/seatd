import { type BoundPlan, subscriptionsFor } from "./signal-bindings.policy.ts";
import { readIntegerIn } from "./signal-rules.policy.ts";
import type {
  AllocationPage,
  AllocationQuery,
  IngestResult,
  SignalStore,
  SignalSubscription,
  SubscriptionAddress,
  TapAckRequest,
  TapDeltaPage,
  TapDeltaRequest,
  TapDeltaSource,
} from "./signals.types.ts";

const DEFAULT_PAGE_LIMIT = 64;
const MAX_PAGE_LIMIT = 64;
const DEFAULT_MAX_PAGES = 64;
const MAX_CATCHUP_PAGES = 1024;

interface SubscriberOptions {
  readonly pageLimit?: number;
}

interface CatchUpOptions {
  readonly maxPages?: number;
}

class SignalSubscriber {
  private readonly source: TapDeltaSource;
  private readonly store: SignalStore;
  private readonly pageLimit: number;

  constructor(source: TapDeltaSource, store: SignalStore, options?: SubscriberOptions) {
    this.source = source;
    this.store = store;
    this.pageLimit = readIntegerIn(options?.pageLimit ?? DEFAULT_PAGE_LIMIT, 1, MAX_PAGE_LIMIT);
  }

  /** Resume the host-installed grants from their committed offsets. No write
   * to the program, no profile chosen by the observer, no role delegation. */
  async follow(run: string, admitted: BoundPlan): Promise<readonly SignalSubscription[]> {
    const subscriptions = subscriptionsFor(run, admitted);
    const deliveries = await Promise.allSettled(
      subscriptions.map(async (subscription) => {
        this.register(subscription);
        return await this.catchUp(subscription);
      }),
    );
    const failed = deliveries
      .filter((delivery) => delivery.status === "rejected")
      .map((delivery) => delivery.reason);
    if (failed.length > 0) {
      throw new AggregateError(failed, "Binding delivery incomplete");
    }
    return subscriptions;
  }

  register(subscription: SignalSubscription): void {
    this.store.register(subscription);
  }

  async syncOnce(address: SubscriptionAddress): Promise<IngestResult> {
    const after = this.store.cursor(address);
    const page = await this.source.deltas({ ...address, after, limit: this.pageLimit });
    this.store.ingestPage(address, page);
    const committed = this.store.cursor(address);
    // A fresh store can be behind what the grant acknowledged, and an acknowledgement never moves back.
    let { acknowledged } = page;
    if (committed > acknowledged) {
      ({ acknowledged } = await this.source.ack({ ...address, through: committed }));
    }
    this.store.markAcknowledged(address, Math.min(acknowledged, committed));
    return {
      fetched: page.deltas.length,
      through: committed,
      head: page.head,
      acknowledged: this.store.acknowledged(address),
      hasGap: page.gap !== undefined,
    };
  }

  async catchUp(address: SubscriptionAddress, options?: CatchUpOptions): Promise<IngestResult> {
    const maxPages = readIntegerIn(options?.maxPages ?? DEFAULT_MAX_PAGES, 1, MAX_CATCHUP_PAGES);
    return await this.drainPages(address, { remaining: maxPages, fetched: 0, hasGap: false });
  }

  allocations(query: AllocationQuery): AllocationPage {
    return this.store.page(query);
  }

  private async drainPages(
    address: SubscriptionAddress,
    state: { readonly remaining: number; readonly fetched: number; readonly hasGap: boolean },
  ): Promise<IngestResult> {
    const before = this.store.cursor(address);
    const step = await this.syncOnce(address);
    const fetched = state.fetched + step.fetched;
    const hasGap = state.hasGap || step.hasGap;
    if (step.through >= step.head || step.through === before || state.remaining <= 1) {
      return { ...step, fetched, hasGap };
    }
    return await this.drainPages(address, { remaining: state.remaining - 1, fetched, hasGap });
  }
}

interface ProgramReader {
  call(action: string, fields: Record<string, string | number>): Promise<unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isEndpoint(value: unknown): boolean {
  return (
    value === undefined ||
    (isRecord(value) &&
      isRecord(value.template) &&
      typeof value.template.id === "string" &&
      (value.signals === undefined || Array.isArray(value.signals)))
  );
}

// The binding parser validates the signal declarations when the reader follows the plan.
function isPlan(value: unknown): value is BoundPlan {
  return (
    isRecord(value) &&
    isEndpoint(value.endpoint) &&
    (value.caps === undefined ||
      (Array.isArray(value.caps) &&
        value.caps.every(
          (cap: unknown) => isRecord(cap) && typeof cap.id === "string" && isEndpoint(cap.endpoint),
        )))
  );
}

function admittedPlan(snapshot: unknown): BoundPlan {
  if (
    !(
      isRecord(snapshot) &&
      isRecord(snapshot.history) &&
      isRecord(snapshot.history.admission) &&
      isPlan(snapshot.history.admission.plan)
    )
  ) {
    throw new Error("Expected an admitted program plan");
  }
  return snapshot.history.admission.plan;
}

function isDeltaPage(value: unknown): value is TapDeltaPage {
  return (
    isRecord(value) &&
    typeof value.acknowledged === "number" &&
    typeof value.head === "number" &&
    typeof value.through === "number" &&
    Array.isArray(value.deltas) &&
    (value.gap === undefined ||
      (isRecord(value.gap) && typeof value.gap.from === "number" && typeof value.gap.through === "number"))
  );
}

/** Open the already-authorized projection on a SeatdClient program connection.
 * The subscription definitions are taken only from the admitted run. */
async function observeProgram(
  programs: ProgramReader,
  id: string,
  store: SignalStore,
  options?: SubscriberOptions,
): Promise<{
  reader: SignalSubscriber;
  subscriptions: readonly SignalSubscription[];
  refresh(): Promise<void>;
}> {
  const plan = admittedPlan(await programs.call("show", { id }));
  const source: TapDeltaSource = {
    async deltas({ run, subscriber, revision, after, limit }: TapDeltaRequest): Promise<TapDeltaPage> {
      const page = await programs.call("deltas", { id: run, subscriber, revision, after, limit });
      if (!isDeltaPage(page)) {
        throw new Error("Expected a program delta page");
      }
      return page;
    },
    async ack({ run, subscriber, revision, through }: TapAckRequest): Promise<{ acknowledged: number }> {
      const reply = await programs.call("ack", { id: run, subscriber, revision, through });
      if (!isRecord(reply) || typeof reply.acknowledged !== "number") {
        throw new Error("Expected a program acknowledgement");
      }
      return { acknowledged: reply.acknowledged };
    },
  };
  const reader = new SignalSubscriber(source, store, options);
  const subscriptions = await reader.follow(id, plan);
  return {
    reader,
    subscriptions,
    async refresh(): Promise<void> {
      await reader.follow(id, plan);
    },
  };
}

export type { CatchUpOptions, ProgramReader, SubscriberOptions };
export { observeProgram, SignalSubscriber };
