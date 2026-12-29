import type {
  AllocationPage,
  AnnotationTapDelta,
  ReactionTapDelta,
  Scalar,
  ScalarMap,
  SignalRecipient,
  SignalRecordValue,
  SignalRule,
  SignalSubject,
  SignalSubscription,
} from "./signals.types.ts";

const HEX_SHA256 = /^[0-9a-f]{64}$/u;

/** The identity every award, delivery and scheduled use is stored under: its parts in order, as one hash. */
function digest(parts: readonly unknown[]): string {
  return Bun.CryptoHasher.hash("sha256", JSON.stringify(parts), "hex");
}

interface ReceiptFact {
  readonly operation: string;
  readonly action: string;
  readonly version: number;
  readonly applicationDigest: string;
  readonly fields: ScalarMap;
}

interface AnnotationSlot {
  readonly fields: ScalarMap;
  readonly isDisputed: boolean;
}

interface EvaluatedEvidence {
  readonly address: SignalSubject;
  readonly records: readonly SignalRecordValue[];
}

type SlotReader = (key: string, kind: string) => AnnotationSlot | undefined;

function extractReceiptFact(delta: ReactionTapDelta): ReceiptFact | undefined {
  const { fields } = delta;
  if (fields["input.kind"] !== "receipt") {
    return undefined;
  }
  const { action, operation: rawOperation } = fields;
  if (typeof action !== "string" || action.length === 0) {
    return undefined;
  }
  const operationDigest = fields["operation.digest"];
  let operation: string | undefined;
  if (typeof rawOperation === "string" && rawOperation.length > 0) {
    operation = rawOperation;
  } else if (typeof operationDigest === "string" && operationDigest.length > 0) {
    operation = operationDigest;
  }
  if (operation === undefined) {
    return undefined;
  }
  const rawVersion = fields["receipt.version"];
  let version = 1;
  if (typeof rawVersion === "number" && Number.isSafeInteger(rawVersion)) {
    version = rawVersion;
  }
  const rawApp = fields["receipt.application"];
  let applicationDigest = `app:${digest([delta.seq, operation])}`;
  if (typeof rawApp === "string" && rawApp.length > 0) {
    applicationDigest = rawApp;
  }
  return {
    operation,
    action,
    version,
    applicationDigest,
    fields,
  };
}

function matchRuleSubject(
  rule: SignalRule,
  receipt: ReceiptFact,
  note?: Pick<AnnotationTapDelta, "version" | "kind" | "key">,
): string | undefined {
  if (rule.profile || rule.action !== receipt.action) {
    return undefined;
  }
  if (note && note.version !== receipt.version) {
    return undefined;
  }
  if (rule.source === "receipt") {
    const key = receipt.applicationDigest;
    if (!note || (note.kind === rule.decision?.kind && note.key === key)) {
      return key;
    }
    return undefined;
  }
  if (note && (note.kind === rule.kind || note.kind === rule.decision?.kind)) {
    return note.key;
  }
  return undefined;
}

function readRecipient(
  fields: ScalarMap,
  expected: NonNullable<SignalRule["decision"]>,
): SignalRecipient | undefined {
  const id = fields["annotation.fields.id"];
  const actor = fields["annotation.fields.actor"];
  const role = fields["annotation.fields.role"];
  const checkpoint = fields["annotation.fields.checkpoint"];
  if (
    typeof id === "string" &&
    id.trim() !== "" &&
    typeof actor === "string" &&
    actor.trim() !== "" &&
    !["host", "rule", "human"].includes(actor) &&
    role === expected.role &&
    checkpoint === expected.checkpoint
  ) {
    return { id, actor, role, checkpoint };
  }
  return undefined;
}

function evaluateCredit(
  rule: SignalRule,
  mapping: SignalRule["values"][number],
  options: { readonly subjectKey: string; readonly readSlot: SlotReader },
): SignalRecordValue | undefined {
  const { label, value } = mapping;
  if (!rule.decision || value === undefined) {
    return undefined;
  }
  const decision = options.readSlot(options.subjectKey, rule.decision.kind);
  if (!decision) {
    return { kind: "exclusion", reason: "missing-decision" };
  }
  if (decision.isDisputed) {
    return { kind: "exclusion", reason: "disputed" };
  }
  const recipient = readRecipient(decision.fields, rule.decision);
  if (!recipient) {
    return { kind: "exclusion", reason: "ineligible-decision" };
  }
  return { kind: "allocation", label, value, recipient };
}

function evaluateEvidence(
  rule: SignalRule,
  receipt: ReceiptFact,
  options: { readonly subjectKey: string; readonly readSlot: SlotReader },
): EvaluatedEvidence | undefined {
  const address: SignalSubject = {
    rule: rule.id,
    operation: receipt.operation,
    version: receipt.version,
    subject: options.subjectKey,
    units: rule.units,
  };
  let scalar: Scalar | undefined;
  if (rule.source === "receipt") {
    if (Object.hasOwn(receipt.fields, rule.field)) {
      scalar = receipt.fields[rule.field];
    }
  } else if (rule.kind !== undefined) {
    const report = options.readSlot(options.subjectKey, rule.kind);
    if (!report) {
      return undefined;
    }
    if (report.isDisputed) {
      return { address, records: [{ kind: "exclusion", reason: "disputed" }] };
    }
    if (Object.hasOwn(report.fields, rule.field)) {
      scalar = report.fields[rule.field];
    }
  }
  const mapping = rule.values.find(({ when }) => when === scalar);
  if (!mapping) {
    let reason = "unmapped";
    if (scalar === undefined) {
      reason = "unsupported-evidence";
    }
    return { address, records: [{ kind: "exclusion", reason }] };
  }
  const records: SignalRecordValue[] = [{ kind: "label", label: mapping.label }];
  const award = evaluateCredit(rule, mapping, options);
  if (award) {
    records.push(award);
  }
  return { address, records };
}

function awardIdentity(run: string, address: SignalSubject): string {
  const { rule, operation, version, subject } = address;
  return digest([run, rule, operation, version, subject]);
}

function awardBasis(rule: SignalRule): string {
  return JSON.stringify([rule.source, rule.kind, rule.field, rule.decision?.kind]);
}

function maskOperation(value: string): string {
  if (HEX_SHA256.test(value)) {
    return value;
  }
  return Bun.CryptoHasher.hash("sha256", value, "hex");
}

function projectPageOperations(subscription: SignalSubscription, page: AllocationPage): AllocationPage {
  if (subscription.fields.includes("operation")) {
    return page;
  }
  return {
    ...page,
    gaps: page.gaps.map((gap) => {
      if (gap.operation === undefined) {
        return gap;
      }
      return { ...gap, operation: maskOperation(gap.operation) };
    }),
    changes: page.changes.map((change) => ({ ...change, operation: maskOperation(change.operation) })),
  };
}

export type { AnnotationSlot, EvaluatedEvidence, ReceiptFact, SlotReader };
export {
  awardBasis,
  awardIdentity,
  digest,
  evaluateEvidence,
  extractReceiptFact,
  matchRuleSubject,
  projectPageOperations,
};
