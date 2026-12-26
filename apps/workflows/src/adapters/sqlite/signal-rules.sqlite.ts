import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";

const MAX_CHANNELS = 32;
const MAX_VARIANTS = 32;
const MAX_TEXT = 256;
const ruleKeys = ["id", "action", "source", "kind", "field", "values", "units", "decision", "required"];
const decisionKeys = ["kind", "role", "checkpoint"];
const decisionFields = ["id", "actor", "role", "checkpoint"].map((name) => `annotation.fields.${name}`);
const validId = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/u;

interface Mapping extends JsonObject {
  readonly when: string | boolean | number;
  readonly label: string;
  readonly value?: number;
}

interface Decision extends JsonObject {
  readonly kind: string;
  readonly role: string;
  readonly checkpoint: string;
}

interface SignalRule extends JsonObject {
  readonly id: string;
  readonly action: string;
  readonly source: "receipt" | "annotation";
  readonly kind?: string;
  readonly field: string;
  readonly values: readonly Mapping[];
  readonly units: string;
  readonly decision?: Decision;
  readonly required?: true;
}

function readIdentifier(value: unknown, name: string): string {
  if (typeof value !== "string" || !validId.test(value)) {
    throw new Error(`Invalid ${name}`);
  }
  return value;
}

function record(value: JsonValue | undefined, keys: readonly string[]): JsonObject {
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

function mapping(input: JsonValue, field: string): Mapping {
  const variant = record(input, ["when", "label", "value"]);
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

function mappings(input: JsonValue | undefined, field: string): Mapping[] {
  if (!Array.isArray(input) || input.length === 0 || input.length > MAX_VARIANTS) {
    throw new Error("Expected bounded signal mappings");
  }
  const seen = new Set<Mapping["when"]>();
  const result: Mapping[] = [];
  for (const raw of input) {
    const variant = mapping(raw, field);
    if (seen.has(variant.when)) {
      throw new Error("Duplicate signal match");
    }
    seen.add(variant.when);
    result.push(variant);
  }
  return result;
}

function recipient(input: JsonValue, fields: readonly string[], kind?: string): Decision {
  const decision = record(input, decisionKeys);
  if (!decisionFields.every((field) => fields.includes(field))) {
    throw new Error("Signal decision requires explicit field grants");
  }
  if (kind === decision.kind) {
    throw new Error("A signal cannot certify its own decision");
  }
  return {
    kind: readIdentifier(decision.kind, "decision kind"),
    role: boundedText(decision.role),
    checkpoint: boundedText(decision.checkpoint),
  };
}

// The grant has already passed the path grammar and private-name exclusions.
function binding(rule: JsonObject, fields: readonly string[]): Pick<SignalRule, "field" | "source" | "kind"> {
  const { source, field, kind } = rule;
  if (typeof field !== "string" || !fields.includes(field)) {
    throw new Error("Signal field not granted");
  }
  const [group, section] = field.split(".");
  if (source === "annotation" && group === "annotation" && section === "fields") {
    return { source, field, kind: readIdentifier(kind, "annotation kind") };
  }
  const receipt =
    group === "receipt" && (section === "outcome" || section === "fields" || section === "findings");
  if (source === "receipt" && kind === undefined && receipt) {
    return { source, field };
  }
  throw new Error("Invalid signal evidence binding");
}

function channel(input: JsonValue, fields: readonly string[]): SignalRule {
  const rule = record(input, ruleKeys);
  const evidence = binding(rule, fields);
  const values = mappings(rule.values, evidence.field);
  const { required, decision } = rule;
  if (
    required !== undefined &&
    (required !== true || decision === undefined || values.some((variant) => variant.value === undefined))
  ) {
    throw new Error("Required signals need numeric mappings and a decision");
  }
  const signal: SignalRule = {
    id: readIdentifier(rule.id, "signal identifier"),
    action: boundedText(rule.action),
    ...evidence,
    values,
    units: boundedText(rule.units),
    ...(decision !== undefined && { decision: recipient(decision, fields, evidence.kind) }),
  };
  if (required === true) {
    return { ...signal, required };
  }
  return signal;
}

function signalRules(input: JsonValue, fields: readonly string[]): SignalRule[] {
  if (!Array.isArray(input) || input.length > MAX_CHANNELS) {
    throw new Error("Expected bounded signal channels");
  }
  const channels = new Map<string, SignalRule>();
  for (const raw of input) {
    const rule = channel(raw, fields);
    if (channels.has(rule.id)) {
      throw new Error("Duplicate signal channel");
    }
    channels.set(rule.id, rule);
  }
  return [...channels.values()].toSorted((a, b) => Number(a.id > b.id) - Number(a.id < b.id));
}

export type { SignalRule };
export { readIdentifier, signalRules };
