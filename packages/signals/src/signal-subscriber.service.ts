import { type BoundPlan, subscriptionsFor } from "./signal-bindings.policy.ts";
import { readIntegerIn } from "./signal-rules.policy.ts";
import type {
  AllocationPage,
  AllocationQuery,
  IngestResult,
  SignalStore,
  SignalSubscription,
  SubscriptionAddress,
  TapDeltaPage,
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
    let acknowledged = this.store.acknowledged(address);
    if (committed > acknowledged) {
      const reply = await this.source.ack({ ...address, through: committed });
      this.store.markAcknowledged(address, reply.acknowledged);
      acknowledged = this.store.acknowledged(address);
    }
    return {
      fetched: page.deltas.length,
      through: committed,
      head: page.head,
      acknowledged,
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

/** Open the already-authorized projection on a SeatdClient program connection.
 * The subscription definitions are taken only from the admitted run. */
async function observeProgram(
  programs: ProgramReader,
  id: string,
  store: SignalStore,
  options?: SubscriberOptions,
): Promise<{ reader: SignalSubscriber; subscriptions: readonly SignalSubscription[]; refresh(): Promise<void> }> {
  const snapshot = await programs.call("show", { id }) as { history: { admission: { plan: BoundPlan } } };
  const source: TapDeltaSource = {
    async deltas({ run, subscriber, revision, after, limit }): Promise<TapDeltaPage> {
      return await programs.call("deltas", { id: run, subscriber, revision, after, limit }) as TapDeltaPage;
    },
    async ack({ run, subscriber, revision, through }): Promise<{ acknowledged: number }> {
      return await programs.call("ack", { id: run, subscriber, revision, through }) as { acknowledged: number };
    },
  };
  const reader = new SignalSubscriber(source, store, options);
  const subscriptions = await reader.follow(id, snapshot.history.admission.plan);
  return {
    reader,
    subscriptions,
    async refresh(): Promise<void> {
      await reader.follow(id, snapshot.history.admission.plan);
    },
  };
}

export type { CatchUpOptions, ProgramReader, SubscriberOptions };
export { observeProgram, SignalSubscriber };
