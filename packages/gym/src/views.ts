import { MemorySignalStore } from "@seatd/signals/memory";
import { parseSignalSubscription } from "@seatd/signals/rules";
import { SignalSubscriber } from "@seatd/signals/subscriber";
import type {
  AllocationPage,
  IngestResult,
  Rule,
  SignalChange,
  SignalGap,
  SignalRule,
  SignalStore,
  SignalSubscription,
  SubscriptionAddress,
  TapDeltaSource,
} from "@seatd/signals/types";
import type { LabelRule, ViewSpec } from "./gym.types.ts";

const DEFAULT_LIMIT = 64;

interface GymViewSnapshot {
  readonly view: string;
  readonly purpose: ViewSpec["purpose"];
  readonly isReady: boolean;
  readonly through: number;
  readonly head: number;
  readonly labels: readonly Extract<SignalChange, { readonly kind: "label" }>[];
  readonly allocations: readonly Extract<SignalChange, { readonly kind: "allocation" }>[];
  readonly exclusions: readonly Extract<SignalChange, { readonly kind: "exclusion" }>[];
  readonly gaps: readonly SignalGap[];
}

interface ViewProjectorOptions {
  readonly run: string;
  readonly revision?: number;
  readonly store?: SignalStore;
  readonly pageLimit?: number;
}

function toSignalRule(rule: LabelRule): SignalRule | Rule {
  if ("on" in rule) {
    return rule;
  }
  return {
    id: rule.id,
    action: rule.action,
    source: rule.source,
    ...(rule.kind !== undefined && { kind: rule.kind }),
    field: rule.field,
    values: rule.values.map((entry) => ({
      when: entry.when,
      label: entry.label,
      ...(entry.value !== undefined && { value: entry.value }),
    })),
    units: rule.units,
    ...(rule.decision !== undefined && { decision: { ...rule.decision } }),
    ...(rule.isRequired !== undefined && { required: rule.isRequired }),
  };
}

/** Lower a Layer-2 Gym ViewSpec into a validated @seatd/signals SignalSubscription. */
function toSignalSubscription(
  run: string,
  viewSpec: ViewSpec,
  options?: { readonly revision?: number },
): SignalSubscription {
  return parseSignalSubscription({
    run,
    subscriber: viewSpec.subscriber,
    revision: options?.revision ?? 1,
    fields: [...viewSpec.fields],
    retention: viewSpec.retention,
    signals: viewSpec.rules.map(toSignalRule),
  });
}

function partitionChanges(page: AllocationPage): {
  readonly labels: readonly Extract<SignalChange, { readonly kind: "label" }>[];
  readonly allocations: readonly Extract<SignalChange, { readonly kind: "allocation" }>[];
  readonly exclusions: readonly Extract<SignalChange, { readonly kind: "exclusion" }>[];
} {
  const labelRows: Extract<SignalChange, { readonly kind: "label" }>[] = [];
  const allocationRows: Extract<SignalChange, { readonly kind: "allocation" }>[] = [];
  const exclusionRows: Extract<SignalChange, { readonly kind: "exclusion" }>[] = [];
  for (const change of page.changes) {
    if (change.kind === "label") {
      labelRows.push(change);
    } else if (change.kind === "allocation") {
      allocationRows.push(change);
    } else {
      exclusionRows.push(change);
    }
  }
  return { labels: labelRows, allocations: allocationRows, exclusions: exclusionRows };
}

/**
 * Pure Layer-2 subscriber projecting post-commit tap deltas into Gym label/credit views
 * without adding any Gym or RL table to workflows.sqlite.
 */
class GymViewProjector {
  private readonly viewSpec: ViewSpec;
  private readonly address: SubscriptionAddress;
  private readonly subscriber: SignalSubscriber;

  constructor(source: TapDeltaSource, viewSpec: ViewSpec, options: ViewProjectorOptions) {
    this.viewSpec = viewSpec;
    const subscription = toSignalSubscription(options.run, viewSpec, { revision: options.revision ?? 1 });
    this.address = {
      run: subscription.run,
      subscriber: subscription.subscriber,
      revision: subscription.revision,
    };
    const store = options.store ?? new MemorySignalStore();
    if (options.pageLimit === undefined) {
      this.subscriber = new SignalSubscriber(source, store);
    } else {
      this.subscriber = new SignalSubscriber(source, store, { pageLimit: options.pageLimit });
    }
    this.subscriber.register(subscription);
  }

  async syncOnce(): Promise<IngestResult> {
    return await this.subscriber.syncOnce(this.address);
  }

  async catchUp(maxPages?: number): Promise<IngestResult> {
    if (maxPages === undefined) {
      return await this.subscriber.catchUp(this.address);
    }
    return await this.subscriber.catchUp(this.address, { maxPages });
  }

  snapshot(options?: { readonly after?: number; readonly limit?: number }): GymViewSnapshot {
    const page = this.subscriber.allocations({
      ...this.address,
      after: options?.after ?? 0,
      limit: options?.limit ?? DEFAULT_LIMIT,
    });
    const partitioned = partitionChanges(page);
    return {
      view: this.viewSpec.name,
      purpose: this.viewSpec.purpose,
      isReady: page.isReady,
      through: page.through,
      head: page.head,
      ...partitioned,
      gaps: page.gaps,
    };
  }
}

export type { GymViewSnapshot, ViewProjectorOptions };
export { GymViewProjector, toSignalSubscription };
