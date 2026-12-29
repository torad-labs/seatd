import { parseSignalSubscription } from "@seatd/signals";
import { MemorySignalStore } from "@seatd/signals/memory";
import { SignalSubscriber } from "@seatd/signals/subscriber";
import type {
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
    this.subscriber = new SignalSubscriber(source, options.store ?? new MemorySignalStore());
    this.subscriber.register(subscription);
  }

  async syncOnce(): Promise<IngestResult> {
    return await this.subscriber.syncOnce(this.address);
  }

  async catchUp(): Promise<IngestResult> {
    return await this.subscriber.catchUp(this.address);
  }

  snapshot(options?: { readonly after?: number; readonly limit?: number }): GymViewSnapshot {
    const page = this.subscriber.allocations({
      ...this.address,
      after: options?.after ?? 0,
      limit: options?.limit ?? DEFAULT_LIMIT,
    });
    return {
      view: this.viewSpec.name,
      purpose: this.viewSpec.purpose,
      isReady: page.isReady,
      through: page.through,
      head: page.head,
      labels: page.changes.filter((change) => change.kind === "label"),
      allocations: page.changes.filter((change) => change.kind === "allocation"),
      exclusions: page.changes.filter((change) => change.kind === "exclusion"),
      gaps: page.gaps,
    };
  }
}

export type { GymViewSnapshot, ViewProjectorOptions };
export { GymViewProjector, toSignalSubscription };
