/**
 * Layer-2 post-commit observation and credit rules (`@seatd/signals`).
 *
 * Compiles binding-attached signal rules into narrow read-only tap field grants (`bindSignals`).
 * Signal subscribers derive labels, causal model-decision credit, withdrawals and trainer
 * export eligibility asynchronously without participating in operational program control.
 */
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { exportEligibility as assessExport } from "./signal-export.policy.ts";
import { lowerProfile, profileFields } from "./signal-profile.policy.ts";
import type { Rule, SignalDecision, SignalMapping, SignalRule, SignalSubscription } from "./signals.types.ts";

const MAX_CHANNELS = 32;
const MAX_VARIANTS = 32;
const MAX_FIELDS = 32;
const MAX_RETENTION = 4096;
const MAX_TEXT = 256;

const ruleKeys: readonly string[] = [
  "id",
  "action",
  "source",
  "kind",
  "field",
  "values",
  "units",
  "decision",
  "required",
];
const decisionKeys: readonly string[] = ["kind", "role", "checkpoint"];
const decisionFields: readonly string[] = ["id", "actor", "role", "checkpoint"].map(
  (name) => `annotation.fields.${name}`,
);
const validId = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/u;
const privateName = /payload|credential|password|token|secret|authorization|api[_-]?key|cookie/iu;

function readSignalIdentifier(value: unknown, label: string): string {
  if (typeof value !== "string" || !validId.test(value)) {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

function readIntegerIn(value: unknown, min: number, max: number = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error("Invalid signal range");
  }
  return value;
}

function readObject(value: JsonValue | undefined, keys: readonly string[]): JsonObject {
  if (!isJsonObjectValue(value) || Object.keys(value).some((key) => !keys.includes(key))) {
    throw new Error("Invalid signal declaration");
  }
  return value;
}

function boundedText(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > MAX_TEXT || value.includes("\0")) {
    throw new Error("Expected bounded signal text");
  }
  return value;
}

function parseMapping(input: JsonValue, field: string): SignalMapping {
  const variant = readObject(input, ["when", "label", "value"]);
  const { when, value } = variant;
  if (
    (field === "receipt.outcome" && typeof when !== "string") ||
    (field.startsWith("receipt.findings.") && typeof when !== "boolean") ||
    (typeof when !== "string" && typeof when !== "boolean" && typeof when !== "number")
  ) {
    throw new Error("Invalid signal match type");
  }
  if (
    (typeof when === "string" && when.length > MAX_TEXT) ||
    (typeof when === "number" && !Number.isFinite(when)) ||
    (value !== undefined && (typeof value !== "number" || !Number.isFinite(value)))
  ) {
    throw new Error("Invalid signal value");
  }
  const label = boundedText(variant.label);
  return { when, label, ...(value !== undefined && { value }) };
}

function parseMappings(input: JsonValue | undefined, field: string): SignalMapping[] {
  if (!Array.isArray(input) || input.length === 0 || input.length > MAX_VARIANTS) {
    throw new Error("Expected bounded signal mappings");
  }
  const seen = new Set<SignalMapping["when"]>();
  const result: SignalMapping[] = [];
  for (const raw of input) {
    const variant = parseMapping(raw, field);
    if (seen.has(variant.when)) {
      throw new Error("Duplicate signal match");
    }
    seen.add(variant.when);
    result.push(variant);
  }
  return result;
}

function parseDecision(input: JsonValue, fields: readonly string[], kind?: string): SignalDecision {
  const decision = readObject(input, decisionKeys);
  if (!decisionFields.every((field) => fields.includes(field))) {
    throw new Error("Signal decision requires explicit field grants");
  }
  if (kind === decision.kind) {
    throw new Error("A signal cannot certify its own decision");
  }
  return {
    kind: readSignalIdentifier(decision.kind, "decision kind"),
    role: boundedText(decision.role),
    checkpoint: boundedText(decision.checkpoint),
  };
}

function parseBinding(
  rule: JsonObject,
  fields: readonly string[],
): Pick<SignalRule, "field" | "source" | "kind"> {
  const { source, field, kind } = rule;
  if (typeof field !== "string" || !fields.includes(field) || privateName.test(field)) {
    throw new Error("Signal field not granted");
  }
  const [group, section] = field.split(".");
  if (source === "annotation" && group === "annotation" && section === "fields") {
    return { source, field, kind: readSignalIdentifier(kind, "annotation kind") };
  }
  const isReceipt =
    group === "receipt" && (section === "outcome" || section === "fields" || section === "findings");
  if (source === "receipt" && kind === undefined && isReceipt) {
    return { source, field };
  }
  throw new Error("Invalid signal evidence binding");
}

function parseChannel(input: JsonValue, fields: readonly string[]): SignalRule {
  if (isJsonObjectValue(input) && Object.hasOwn(input, "on")) {
    return lowerProfile(input, fields);
  }
  if (isJsonObjectValue(input) && isJsonObjectValue(input.profile)) {
    return lowerProfile(input.profile, fields);
  }
  const rule = readObject(input, ruleKeys);
  const evidence = parseBinding(rule, fields);
  const values = parseMappings(rule.values, evidence.field);
  const { required, decision } = rule;
  if (
    required !== undefined &&
    (required !== true || decision === undefined || values.some((variant) => variant.value === undefined))
  ) {
    throw new Error("Required signals need numeric mappings and a decision");
  }
  const signal: SignalRule = {
    id: readSignalIdentifier(rule.id, "signal identifier"),
    action: boundedText(rule.action),
    ...evidence,
    values,
    units: boundedText(rule.units),
    ...(decision !== undefined && { decision: parseDecision(decision, fields, evidence.kind) }),
  };
  if (required === true) {
    return { ...signal, required };
  }
  return signal;
}

function parseSignalRules(input: JsonValue, grantedFields: readonly string[]): SignalRule[] {
  if (!Array.isArray(input) || input.length > MAX_CHANNELS) {
    throw new Error("Expected bounded signal channels");
  }
  const channels = new Map<string, SignalRule>();
  for (const raw of input) {
    const rule = parseChannel(raw, grantedFields);
    if (channels.has(rule.id)) {
      throw new Error("Duplicate signal channel");
    }
    channels.set(rule.id, rule);
  }
  return [...channels.values()].toSorted((a, b) => Number(a.id > b.id) - Number(a.id < b.id));
}

function channelContractDigest(rule: SignalRule): string {
  const { required: _obligation, values, ...contract } = rule;
  const mapping = values.map((entry) => JSON.stringify(entry)).toSorted();
  return JSON.stringify({ ...contract, mapping });
}

interface RawSignalSubscription {
  readonly run: string;
  readonly subscriber: string;
  readonly revision: number;
  readonly fields: readonly string[];
  readonly retention: number;
  readonly signals: JsonValue;
}

function parseSignalSubscription(input: RawSignalSubscription): SignalSubscription {
  if (typeof input.run !== "string" || input.run.length === 0 || input.run.includes("\0")) {
    throw new Error("Expected signal run");
  }
  if (!Array.isArray(input.fields) || input.fields.length > MAX_FIELDS) {
    throw new Error("Invalid signal field grant");
  }
  const sortedFields = input.fields
    .map((field) => {
      if (typeof field !== "string" || field.length === 0 || privateName.test(field)) {
        throw new Error("Invalid signal field grant");
      }
      return field;
    })
    .toSorted((left, right) => Number(left > right) - Number(left < right));
  const signals = parseSignalRules(input.signals, sortedFields);
  return {
    run: input.run,
    subscriber: readSignalIdentifier(input.subscriber, "signal subscriber"),
    revision: readIntegerIn(input.revision, 1),
    fields: sortedFields,
    retention: readIntegerIn(input.retention, 1, MAX_RETENTION),
    signals,
  };
}

/**
 * Compile the binding's approved rules into a subscription. Give only its
 * fields to the tap owner, and register the subscription with the external
 * SignalSubscriber. The run and pinned revision identify a delivery; changing
 * a channel's meaning requires a new label, not just a new subscriber.
 *
 * Weights are keyed by decision identity, never traversal position. Receipts
 * must come from a tap that authenticates the issuer and application and
 * omits any lineage that is not available for training.
 */
function bindSignals(
  input: Omit<RawSignalSubscription, "fields" | "signals"> & { readonly signals: readonly Rule[] },
): SignalSubscription {
  const fields = [
    ...profileFields,
    "receipt.fields.applied",
    "receipt.fields.baselineClean",
    "receipt.fields.unassisted",
    "receipt.fields.completeContributors",
    // Keep the pinned tap grant byte-compatible. Only causal decisions identify the serving checkpoint.
    "receipt.fields.servedCheckpoint",
    "receipt.fields.proposed",
  ];
  if (input.signals.some((rule) => rule.credit.policy === "transfer@1")) {
    fields.push("receipt.fields.comparison");
  }
  return parseSignalSubscription({ ...input, fields });
}

interface Deployment {
  subscribe(request: {
    id: string;
    profile: { id: string; reader: string; revision: number; retention: number; fields: readonly string[] };
  }): Promise<unknown>;
}

/** Install just the approved grant. The projection and its rules never enter the program. */
async function attachSignals(
  deployment: Deployment,
  subscription: SignalSubscription,
  reader: string,
): Promise<void> {
  const { run, subscriber, revision, retention, fields } = subscription;
  await deployment.subscribe({ id: run, profile: { id: subscriber, reader, revision, retention, fields } });
}

const exportEligibility: typeof assessExport = assessExport;

export type { ExportEligibility, ExportGrant, NativeSpan, OutcomeGrant } from "./signal-export.policy.ts";
export type { Rule } from "./signals.types.ts";
export type { RawSignalSubscription };
export {
  attachSignals,
  bindSignals,
  channelContractDigest,
  exportEligibility,
  parseSignalRules,
  parseSignalSubscription,
  readIntegerIn,
  readSignalIdentifier,
};
