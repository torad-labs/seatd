import { claimValue, evaluateProfile, memberKey, recordId } from "./signal-credit.policy.ts";
import {
  type AnnotationSlot,
  awardBasis,
  awardIdentity,
  type EvaluatedEvidence,
  evaluateEvidence,
  matchRuleSubject,
  type ReceiptFact,
} from "./signal-evaluator.policy.ts";
import type {
  AnnotationTapDelta,
  SignalGap,
  SignalRecordValue,
  SignalRule,
  SignalSubscription,
  TapDelta,
  TapGap,
} from "./signals.types.ts";

interface AwardEntry {
  readonly run: string;
  readonly basis: string;
  readonly award: string;
  isActive: boolean;
}

interface MemberEntry {
  readonly kind: string;
  readonly isDisputed: boolean;
  readonly record: string;
}

interface ChangeEntry {
  readonly cursor: number;
  readonly sign: 1 | -1;
  readonly record: string;
}

interface ViewState {
  readonly subscription: SignalSubscription;
  readonly wire: string;
  tapCursor: number;
  tapAcknowledged: number;
  head: number;
  delivered: number;
  readonly feedGaps: TapGap[];
  readonly receipts: Map<string, ReceiptFact>;
  readonly annotations: Map<string, AnnotationSlot>;
  readonly required: Set<string>;
  readonly members: Map<string, Map<string, MemberEntry>>;
  readonly changes: ChangeEntry[];
}

function slotKey(operation: string, version: number, key: string, kind: string): string {
  return JSON.stringify([operation, version, key, kind]);
}

function requiredKey(rule: string, operation: string): string {
  return JSON.stringify([rule, operation]);
}

function recordAnnotation(view: ViewState, delta: AnnotationTapDelta): void {
  const key = slotKey(delta.operation, delta.version, delta.key, delta.kind);
  const existing = view.annotations.get(key);
  if (existing?.isDisputed === true) {
    return;
  }
  if (delta.status === "disputed" || delta.sign === -1) {
    view.annotations.set(key, { fields: existing?.fields ?? {}, isDisputed: true });
    return;
  }
  view.annotations.set(key, { fields: delta.fields, isDisputed: false });
}

function claimAward(
  awards: Map<string, AwardEntry>,
  scope: { readonly run: string; readonly id: string; readonly rule: SignalRule; readonly award: string },
  record: SignalRecordValue,
): SignalRecordValue {
  const { run, id, rule, award } = scope;
  const basis = awardBasis(rule);
  if (record.kind === "exclusion" && record.reason === "disputed") {
    const prior = awards.get(id);
    if (prior && prior.basis === basis) {
      prior.isActive = false;
    }
  }
  if (record.kind !== "allocation") {
    return record;
  }
  const existing = awards.get(id);
  if (!existing) {
    awards.set(id, { run, basis, award, isActive: true });
    return record;
  }
  if (existing.basis === basis && existing.award === award && existing.isActive) {
    return record;
  }
  return { kind: "exclusion", reason: "conflicting-award" };
}

function updateLedger(
  awards: Map<string, AwardEntry>,
  view: ViewState,
  context: { readonly rule: SignalRule; readonly evaluated: EvaluatedEvidence },
): void {
  const { run } = view.subscription;
  const { rule, evaluated } = context;
  const { address, records } = evaluated;
  const id = awardIdentity(run, address);
  const next = new Map<string, SignalRecordValue>();
  const award = claimValue(records, rule.units);
  for (const entry of records) {
    const claimed = claimAward(awards, { run, id, rule, award }, entry);
    next.set(JSON.stringify({ id: recordId(id, claimed, rule), ...address, ...claimed }), claimed);
    if (claimed.kind === "allocation") {
      view.required.delete(requiredKey(rule.id, address.operation));
    }
  }
  let current = view.members.get(id);
  if (!current) {
    current = new Map();
    view.members.set(id, current);
  }
  const orderedPrior = [...current.values()].toSorted(
    (left, right) => Number(left.kind > right.kind) - Number(left.kind < right.kind),
  );
  for (const member of orderedPrior) {
    if (!next.delete(member.record)) {
      current.delete(member.kind);
      view.head += 1;
      view.changes.push({ cursor: view.head, sign: -1, record: member.record });
    }
  }
  for (const [record, value] of next) {
    const isDisputed = value.kind === "exclusion" && value.reason === "disputed";
    const key = memberKey(value, rule);
    current.set(key, { kind: key, isDisputed, record });
    view.head += 1;
    view.changes.push({ cursor: view.head, sign: 1, record });
  }
}

function applyProfiles(awards: Map<string, AwardEntry>, view: ViewState, delta: TapDelta): void {
  const { run, signals } = view.subscription;
  for (const rule of signals) {
    const evaluated = evaluateProfile(rule, delta, {
      run,
      read: (id: string) =>
        [...(view.members.get(id)?.values() ?? [])].map(({ record }) => JSON.parse(record)),
    });
    if (evaluated) {
      updateLedger(awards, view, { rule, evaluated });
    }
  }
}

function applyReceipt(
  awards: Map<string, AwardEntry>,
  view: ViewState,
  context: { readonly receipt: ReceiptFact; readonly note?: AnnotationTapDelta },
): void {
  const { receipt, note } = context;
  for (const rule of view.subscription.signals) {
    if (!note && rule.action === receipt.action && rule.required) {
      view.required.delete(requiredKey(rule.id, ""));
      view.required.add(requiredKey(rule.id, receipt.operation));
    }
    const subjectKey = matchRuleSubject(rule, receipt, note);
    if (subjectKey !== undefined) {
      const evaluated = evaluateEvidence(rule, receipt, {
        subjectKey,
        readSlot: (key: string, kind: string): AnnotationSlot | undefined =>
          view.annotations.get(slotKey(receipt.operation, receipt.version, key, kind)),
      });
      if (evaluated) {
        updateLedger(awards, view, { rule, evaluated });
      }
    }
  }
}

function hasDisputedMember(view: ViewState): boolean {
  for (const group of view.members.values()) {
    for (const member of group.values()) {
      if (member.isDisputed) {
        return true;
      }
    }
  }
  return false;
}

function collectGaps(view: ViewState, limit: number): SignalGap[] {
  const gaps: SignalGap[] = view.feedGaps.map((gap) => ({
    reason: "feed-gap",
    from: gap.from,
    through: gap.through,
  }));
  if (hasDisputedMember(view)) {
    gaps.push({ reason: "disputed" });
  }
  const pending = [...view.required]
    .map((entry): [string, string] => JSON.parse(entry))
    .toSorted(([leftRule, leftOp], [rightRule, rightOp]) => {
      if (leftRule !== rightRule) {
        return Number(leftRule > rightRule) - Number(leftRule < rightRule);
      }
      return Number(leftOp > rightOp) - Number(leftOp < rightOp);
    })
    .slice(0, limit);
  for (const [rule, operation] of pending) {
    if (operation === "") {
      gaps.push({ rule, reason: "missing-application" });
    } else {
      gaps.push({ rule, operation, reason: "missing-allocation" });
    }
  }
  return gaps;
}

function collectUnsupported(view: ViewState, limit: number): SignalGap[] {
  const unsupported: SignalGap[] = [];
  for (const group of view.members.values()) {
    const exclusion = group.get("exclusion");
    if (exclusion !== undefined) {
      const parsed: { rule?: string; operation?: string; reason?: string } = JSON.parse(exclusion.record);
      if (
        parsed.reason === "unsupported-evidence" &&
        parsed.rule !== undefined &&
        parsed.operation !== undefined
      ) {
        unsupported.push({ rule: parsed.rule, operation: parsed.operation, reason: "unsupported-evidence" });
        if (unsupported.length >= limit) {
          break;
        }
      }
    }
  }
  return unsupported;
}

export type { AwardEntry, ViewState };
export { applyProfiles, applyReceipt, collectGaps, collectUnsupported, recordAnnotation, requiredKey };
