import { awardIdentity, type EvaluatedEvidence } from "./signal-evaluator.policy.ts";
import { transferValue } from "./signal-transfer.policy.ts";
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

function invalidatesAward(record: SignalRecordValue): boolean {
  return (
    record.kind === "exclusion" &&
    ["disputed", "intervention", "not-model-owned", "changed-effect", "unverified-baseline"].includes(
      record.reason,
    )
  );
}

function recipients(
  credit: Rule["credit"],
  edges: readonly SignalRecipient[],
): readonly SignalRecipient[] | Exclusion {
  const unique = new Map<string, SignalRecipient>();
  for (const { id, actor, role, checkpoint, path, mode } of edges) {
    if (mode !== "model" || actor !== role || actor === "host" || actor === "rule") {
      return exclusion("not-model-owned");
    }
    if (id.trim() === "" || actor.trim() === "" || checkpoint.trim() === "" || role !== credit.role) {
      return exclusion("ineligible-decision");
    }
    const prior = unique.get(id);
    if (prior && (prior.actor !== actor || prior.checkpoint !== checkpoint)) {
      return exclusion("conflicting-decision");
    }
    if (!prior || path === "subject") {
      unique.set(id, { id, actor, role, checkpoint, mode, ...(path !== undefined && { path }) });
    }
  }
  return contributors(credit, unique);
}

function contributors(
  credit: Rule["credit"],
  unique: ReadonlyMap<string, SignalRecipient>,
): readonly SignalRecipient[] | Exclusion {
  if (unique.size === 0) {
    return exclusion("missing-decision");
  }
  const { weights } = credit;
  if (weights) {
    const required = Object.keys(weights);
    const ids = new Set([...unique.values()].map((recipient) => weightKey(weights, recipient)));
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
function weightKey(weights: Readonly<Record<string, number>>, recipient: SignalRecipient): string {
  if (recipient.path !== undefined && Object.hasOwn(weights, `$${recipient.path}`)) {
    return `$${recipient.path}`;
  }
  return recipient.id;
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
  const { fields } = delta;
  if (eligible.some((edge) => edge.checkpoint !== eligible[0]?.checkpoint)) {
    return [exclusion("mixed-checkpoints")];
  }
  if (fields["receipt.fields.unassisted"] !== true) {
    return [exclusion("intervention")];
  }
  if (fields["receipt.fields.completeContributors"] !== true) {
    return [exclusion("incomplete-contributors")];
  }
  if (credit.policy === "transfer@1") {
    const [author] = eligible;
    if (!author) {
      return [exclusion("missing-decision")];
    }
    const value = transferValue(delta, author);
    if (value === undefined) {
      return [exclusion("missing-comparison")];
    }
    return [{ kind: "allocation", label: mapping.label, recipient: author, value }];
  }
  const applied = fields["receipt.fields.applied"];
  if (typeof applied !== "string" || applied.trim() === "" || applied !== fields["receipt.fields.proposed"]) {
    return [exclusion("changed-effect")];
  }
  if (fields["receipt.fields.baselineClean"] !== true) {
    return [exclusion("unverified-baseline")];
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
  if (prior.some(invalidatesAward)) {
    return undefined;
  }
  const records = allocate(profile.credit, delta, { label, value });
  if (prior.some((entry) => entry.kind === "allocation")) {
    const [first] = records;
    if (first?.kind !== "exclusion" || first.reason === "missing-decision") {
      return undefined;
    }
  }
  return [{ kind: "label", label }, ...records];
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
    (delta.affectedLabels === undefined || delta.affectedLabels.includes(profile.label)) &&
    (!Object.hasOwn(fields, "issuer") || fields.issuer === profile.issuer) &&
    (!Object.hasOwn(fields, "suite") || fields.suite === profile.suite) &&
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
  if (delta.source === "reaction" && delta.restriction) {
    // A permission failure carries no trainable identity, even if a malformed
    // upstream delta also contained private fields.
    if (Object.hasOwn(delta.fields, "event") && delta.fields.event !== profile.on) {
      return undefined;
    }
    return { address: redacted, records: [exclusion(delta.restriction)] };
  }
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
  if (
    delta.affectedLabels?.includes(profile.label) &&
    delta.fields.issuer === profile.issuer &&
    delta.fields.suite === profile.suite
  ) {
    return { address, records: [exclusion("disputed")] };
  }
  if (delta.affectedLabels && !Object.hasOwn(delta.fields, "code")) {
    return undefined;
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

export { claimValue, evaluateProfile, invalidatesAward, memberKey, recordId };
