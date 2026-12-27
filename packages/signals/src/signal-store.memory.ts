import { extractReceiptFact, projectPageOperations, type ReceiptFact } from "./signal-evaluator.policy.ts";
import {
  type AwardEntry,
  applyProfiles,
  applyReceipt,
  collectGaps,
  collectUnsupported,
  recordAnnotation,
  requiredKey,
  type ViewState,
} from "./signal-ledger.memory.ts";
import { channelContractDigest, readIntegerIn } from "./signal-rules.policy.ts";
import type {
  AllocationPage,
  AllocationQuery,
  AnnotationTapDelta,
  SignalChange,
  SignalStore,
  SignalSubscription,
  SubscriptionAddress,
  TapDelta,
  TapDeltaPage,
} from "./signals.types.ts";

const MAX_PAGE = 64;

function viewKey({ run, subscriber, revision }: SubscriptionAddress): string {
  return JSON.stringify([run, subscriber, revision]);
}

function storeDirect(
  view: ViewState,
  delta: TapDelta,
  dirtyReceipts: ReceiptFact[],
  dirtyNotes: AnnotationTapDelta[],
): void {
  if (delta.source === "reaction") {
    const receipt = extractReceiptFact(delta);
    if (receipt) {
      view.receipts.set(receipt.operation, receipt);
      dirtyReceipts.push(receipt);
    }
  } else {
    recordAnnotation(view, delta);
    dirtyNotes.push(delta);
  }
}

function storeDeltas(
  awards: Map<string, AwardEntry>,
  view: ViewState,
  page: TapDeltaPage,
): { dirtyReceipts: ReceiptFact[]; dirtyNotes: AnnotationTapDelta[] } {
  if (page.gap && page.gap.through > view.tapCursor) {
    view.feedGaps.push({ from: Math.max(page.gap.from, view.tapCursor + 1), through: page.gap.through });
  }
  const dirtyReceipts: ReceiptFact[] = [];
  const dirtyNotes: AnnotationTapDelta[] = [];
  const hasDirect = view.subscription.signals.some((rule) => !rule.profile);
  for (const delta of page.deltas) {
    if (delta.cursor > view.tapCursor) {
      applyProfiles(awards, view, delta);
      view.tapCursor = delta.cursor;
      if (hasDirect) {
        storeDirect(view, delta, dirtyReceipts, dirtyNotes);
      }
    }
  }
  if (page.through > view.tapCursor) {
    view.tapCursor = page.through;
  }
  return { dirtyReceipts, dirtyNotes };
}

class MemorySignalStore implements SignalStore {
  private readonly contracts = new Map<string, string>();
  private readonly awards = new Map<string, AwardEntry>();
  private readonly views = new Map<string, ViewState>();

  register(subscription: SignalSubscription): void {
    const key = viewKey(subscription);
    const wire = JSON.stringify(subscription);
    const existing = this.views.get(key);
    if (existing) {
      if (existing.wire !== wire) {
        throw new Error("Signal subscription revision already pinned");
      }
      return;
    }
    for (const rule of subscription.signals) {
      const contractKey = JSON.stringify([subscription.run, rule.id]);
      const definition = channelContractDigest(rule);
      const pinned = this.contracts.get(contractKey);
      if (pinned !== undefined && pinned !== definition) {
        throw new Error("Conflicting signal channel; use a new channel identity");
      }
      this.contracts.set(contractKey, definition);
    }
    const required = new Set<string>();
    for (const rule of subscription.signals) {
      if (rule.required) {
        required.add(requiredKey(rule.id, ""));
      }
    }
    this.views.set(key, {
      subscription,
      wire,
      tapCursor: 0,
      tapAcknowledged: 0,
      head: 0,
      delivered: 0,
      feedGaps: [],
      receipts: new Map(),
      annotations: new Map(),
      required,
      members: new Map(),
      changes: [],
    });
  }

  cursor(address: SubscriptionAddress): number {
    return this.requireView(address).tapCursor;
  }

  acknowledged(address: SubscriptionAddress): number {
    return this.requireView(address).tapAcknowledged;
  }

  markAcknowledged(address: SubscriptionAddress, through: number): void {
    const view = this.requireView(address);
    view.tapAcknowledged = readIntegerIn(through, view.tapAcknowledged, view.tapCursor);
  }

  ingestPage(address: SubscriptionAddress, page: TapDeltaPage): void {
    const view = this.requireView(address);
    const { dirtyReceipts, dirtyNotes } = storeDeltas(this.awards, view, page);
    for (const receipt of dirtyReceipts) {
      applyReceipt(this.awards, view, { receipt });
    }
    for (const note of dirtyNotes) {
      const receipt = view.receipts.get(note.operation);
      if (receipt) {
        applyReceipt(this.awards, view, { receipt, note });
      }
    }
  }

  page(query: AllocationQuery): AllocationPage {
    const view = this.requireView(query);
    const after = readIntegerIn(query.after, 0, view.delivered);
    const limit = readIntegerIn(query.limit, 1, MAX_PAGE);
    const gaps = collectGaps(view, limit);
    const isReady = gaps.length === 0;
    for (const unsupported of collectUnsupported(view, limit)) {
      gaps.push(unsupported);
    }
    const start = Math.max(after, view.head - view.subscription.retention);
    if (start > after) {
      gaps.push({ reason: "expired", through: start });
    }
    const through = Math.min(view.head, start + limit);
    view.delivered = Math.max(view.delivered, through);
    const cutoff = view.head - view.subscription.retention;
    while (view.changes[0] && view.changes[0].cursor <= cutoff) {
      view.changes.shift();
    }
    const changes: SignalChange[] = [];
    for (const entry of view.changes) {
      if (entry.cursor > start && entry.cursor <= through) {
        changes.push({ cursor: entry.cursor, sign: entry.sign, ...JSON.parse(entry.record) });
      }
    }
    return projectPageOperations(view.subscription, {
      isReady,
      through,
      head: view.head,
      changes,
      gaps,
    });
  }

  private requireView(address: SubscriptionAddress): ViewState {
    const view = this.views.get(viewKey(address));
    if (!view) {
      throw new Error("Signal subscription not registered");
    }
    return view;
  }
}

export { MemorySignalStore };
