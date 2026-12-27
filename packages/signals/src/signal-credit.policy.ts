import { awardIdentity, type EvaluatedEvidence } from "./signal-evaluator.policy.ts";
import type {
  ReactionTapDelta,
  Rule,
  SignalRecipient,
  SignalRecordValue,
  SignalRule,
  SignalSubject,
  TapDelta,
} from "./signals.types.ts";

type Allocation = Extract<SignalRecordValue, { kind: "allocation" }>;
type Exclusion = Extract<SignalRecordValue, { kind: "exclusion" }>;
type Prior = (id: string) => readonly SignalRecordValue[];

function exclusion(reason: string): Exclusion {
  return { kind: "exclusion", reason };
}

function recipients(
  credit: Rule["credit"],
  edges: readonly SignalRecipient[],
): readonly SignalRecipient[] | Exclusion {
  const unique = new Map<string, SignalRecipient>();
  for (const { id, actor, role, checkpoint, path } of edges) {
    if (id.length === 0 || actor.length === 0 || checkpoint.length === 0 || role !== credit.role) {
      return exclusion("ineligible-decision");
    }
    const prior = unique.get(id);
    if (prior && (prior.actor !== actor || prior.checkpoint !== checkpoint)) {
      return exclusion("conflicting-decision");
    }
    unique.set(id, { id, actor, role, checkpoint, ...(path !== undefined && { path }) });
  }
  if (unique.size === 0) {
    return exclusion("missing-decision");
  }
  const { weights } = credit;
  if (weights) {
    const required = Object.keys(weights);
    const ids = new Set([...unique.values()].map((item) => weightKey(weights, item)));
    if (required.length !== unique.size || required.some((id) => !ids.has(id))) {
      return exclusion("incomplete-contributors");
    }
  } else if (unique.size !== 1) {
    return exclusion("not-isolated");
  }
  return [...unique.values()].toSorted((a, b) => Number(a.id > b.id) - Number(a.id < b.id));
}

// Symbolic paths resolve from authenticated causal edges before dispatch
// identities are known to the author. Exact decision IDs remain valid pins.
function weightKey(weights: Readonly<Record<string, number>>, item: SignalRecipient): string {
  if (item.path !== undefined && Object.hasOwn(weights, `$${item.path}`)) {
    return `$${item.path}`;
  }
  return item.id;
}

function allocate(
  credit: Rule["credit"],
  delta: ReactionTapDelta,
  mapping: { readonly label: string; readonly value: number },
): readonly (Allocation | Exclusion)[] {
  const eligible = recipients(credit, delta.causality ?? []);
  if ("kind" in eligible) {
    return [eligible];
  }
  const { weights } = credit;
  let total = 1;
  if (weights) {
    total = Object.values(weights).reduce((sum, n) => sum + n, 0);
  }
  return eligible.map((recipient) => ({
    kind: "allocation",
    label: mapping.label,
    value: mapping.value * ((weights?.[weightKey(weights, recipient)] ?? 1) / total),
    recipient,
  }));
}

function addressFor(rule: SignalRule, delta: TapDelta): SignalSubject | undefined {
  let { operation, version, subject } = delta.fields;
  if (delta.source === "annotation") {
    ({ operation, version, key: subject } = delta);
  }
  if (
    typeof operation !== "string" ||
    operation.length === 0 ||
    typeof subject !== "string" ||
    subject.length === 0 ||
    typeof version !== "number" ||
    !Number.isSafeInteger(version) ||
    version < 0
  ) {
    return undefined;
  }
  return { rule: rule.id, operation, version, subject, units: rule.units };
}

function rejectReport(
  previous: SignalRecordValue | undefined,
  reason: string,
): readonly Exclusion[] | undefined {
  if (previous) {
    return undefined;
  }
  return [exclusion(reason)];
}

function trainingRecords(
  profile: Rule,
  delta: ReactionTapDelta,
  prior: readonly SignalRecordValue[],
): readonly SignalRecordValue[] | undefined {
  const { code, issuer, suite } = delta.fields;
  const previous = prior.find((entry) => entry.kind === "label");
  if (issuer !== profile.issuer || suite !== profile.suite) {
    return rejectReport(previous, "unapproved-source");
  }
  if (typeof code !== "string" || !Object.hasOwn(profile.translate, code)) {
    return rejectReport(previous, "unmapped");
  }
  const label = profile.translate[code];
  if (label === undefined) {
    return rejectReport(previous, "unsupported-evidence");
  }
  const value = profile.values[label];
  if (value === undefined) {
    return rejectReport(previous, "unsupported-evidence");
  }
  // Contradiction takes precedence over eligibility. A checker need not have
  // a creditable decision path to invalidate its earlier verdict.
  if (previous && previous.label !== label) {
    return [exclusion("disputed")];
  }
  if (prior.some((entry) => entry.kind === "allocation")) {
    return undefined;
  }
  return [{ kind: "label", label }, ...allocate(profile.credit, delta, { label, value })];
}

function trainingSplit(split: unknown): boolean {
  return split === "train" || split === "training";
}

function matches(profile: Rule, delta: TapDelta): boolean {
  const { fields } = delta;
  if (delta.source === "reaction") {
    let event = fields.action;
    if (Object.hasOwn(fields, "event")) {
      ({ event } = fields);
    }
    return fields["input.kind"] === "receipt" && event === profile.on;
  }
  return (
    delta.kind === profile.on &&
    (fields.issuer === undefined || fields.issuer === profile.issuer) &&
    (fields.suite === undefined || fields.suite === profile.suite) &&
    (delta.status === "disputed" || delta.sign === -1) &&
    (!Object.hasOwn(fields, "split") || trainingSplit(fields.split))
  );
}

function evaluateProfile(
  rule: SignalRule,
  delta: TapDelta,
  ledger: { readonly run: string; readonly read: Prior },
): EvaluatedEvidence | undefined {
  const { profile } = rule;
  if (!profile) {
    return undefined;
  }
  const redacted = { rule: rule.id, operation: "", subject: "", version: 0, units: rule.units };
  if (!matches(profile, delta)) {
    return undefined;
  }
  if (delta.source === "reaction" && !trainingSplit(delta.fields.split)) {
    return { address: redacted, records: [exclusion("restricted-split")] };
  }
  const address = addressFor(rule, delta);
  if (!address) {
    return { address: redacted, records: [exclusion("unsupported-evidence")] };
  }
  const prior = ledger.read(awardIdentity(ledger.run, address));
  if (prior.some((entry) => entry.kind === "exclusion" && entry.reason === "disputed")) {
    return undefined;
  }
  if (delta.source === "annotation") {
    return { address, records: [exclusion("disputed")] };
  }
  const records = trainingRecords(profile, delta, prior);
  if (records) {
    return { address, records };
  }
  return undefined;
}

function memberKey(record: SignalRecordValue, rule: SignalRule): string {
  if (rule.profile && record.kind === "allocation") {
    return `allocation:${record.recipient.id}`;
  }
  return record.kind;
}

function recordId(id: string, record: SignalRecordValue, rule: SignalRule): string {
  if (rule.profile && record.kind === "allocation") {
    return Bun.CryptoHasher.hash(
      "sha256",
      JSON.stringify([id, rule.profile.credit.policy, record.recipient.id]),
      "hex",
    );
  }
  return id;
}

function claimValue(records: readonly SignalRecordValue[], units: string): string {
  const allocations = records
    .filter((entry) => entry.kind === "allocation")
    .map((entry) => ({ ...entry, units }));
  if (allocations.length === 1) {
    return JSON.stringify(allocations[0]);
  }
  // Pin the complete split as one claim. A competing reader cannot reserve
  // only one member of a group and leave the remainder partially assigned.
  return JSON.stringify(allocations);
}

export { claimValue, evaluateProfile, memberKey, recordId };
