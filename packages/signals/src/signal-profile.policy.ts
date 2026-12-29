import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { Rule, SignalRule } from "./signals.types.ts";

const profileFields = [
  "input.kind",
  "operation",
  "action",
  "event",
  "issuer",
  "suite",
  "code",
  "subject",
  "version",
  "split",
  "operation.decision",
] as const;

const MAX_ENTRIES = 32;
const MAX_LENGTH = 256;
const profileKeys = ["on", "issuer", "suite", "translate", "label", "values", "credit"];

/** A string that is not blank, at most 256 characters long and free of NUL. */
function boundedText(input: unknown): string {
  if (
    typeof input !== "string" ||
    input.trim().length === 0 ||
    input.length > MAX_LENGTH ||
    input.includes("\0")
  ) {
    throw new Error("Expected bounded signal text");
  }
  return input;
}

function dictionary<T extends string | number>(
  input: JsonValue | undefined,
  parse: (value: JsonValue) => T,
): Record<string, T> {
  if (!isJsonObjectValue(input)) {
    throw new Error("Expected profile dictionary");
  }
  const keys = Object.keys(input).toSorted((left, right) => Number(left > right) - Number(left < right));
  if (keys.length === 0 || keys.length > MAX_ENTRIES) {
    throw new Error("Expected bounded profile dictionary");
  }
  return Object.fromEntries(keys.map((key) => [boundedText(key), parse(input[key] ?? null)]));
}

function score(input: JsonValue): number {
  if (typeof input !== "number" || !Number.isFinite(input)) {
    throw new Error("Expected finite signal value");
  }
  return input;
}

function parseCredit(input: JsonValue | undefined): Rule["credit"] {
  if (
    !isJsonObjectValue(input) ||
    Object.keys(input).some((key) => !["via", "role", "policy", "weights"].includes(key))
  ) {
    throw new Error("Invalid credit declaration");
  }
  const { via, policy } = input;
  if (
    via !== "operation.decision" ||
    !["isolated@1", "shared@1", "weighted@1", "transfer@1"].includes(boundedText(policy))
  ) {
    throw new Error("Unknown credit path or policy");
  }
  const role = boundedText(input.role);
  if ((policy === "isolated@1" || policy === "transfer@1") && input.weights === undefined) {
    return { via, role, policy };
  }
  if (policy !== "shared@1" && policy !== "weighted@1") {
    throw new Error("Isolated credit cannot specify weights");
  }
  const weights = dictionary(input.weights, score);
  const values = Object.values(weights);
  const total = values.reduce((sum, value) => sum + value, 0);
  if (values.some((value) => value < 0) || !Number.isFinite(total) || total <= 0) {
    throw new Error("Invalid credit weights");
  }
  return { via, role, policy, weights };
}

function lowerProfile(input: JsonObject, fields: readonly string[]): SignalRule {
  if (Object.keys(input).some((key) => !profileKeys.includes(key))) {
    throw new Error("Unknown signal profile field");
  }
  if (!profileFields.every((field) => fields.includes(field))) {
    throw new Error("Signal profile requires explicit evidence and lineage grants");
  }
  const profile: Rule = {
    on: boundedText(input.on),
    issuer: boundedText(input.issuer),
    suite: boundedText(input.suite),
    translate: dictionary(input.translate, boundedText),
    label: boundedText(input.label),
    values: dictionary(input.values, score),
    credit: parseCredit(input.credit),
  };
  const values = Object.entries(profile.translate).map(([when, label]) => {
    const value = profile.values[label];
    if (!Object.hasOwn(profile.values, label) || value === undefined) {
      throw new Error("Missing score for translated value");
    }
    return { when, label, value };
  });
  return {
    id: profile.label,
    action: profile.on,
    source: "receipt",
    field: "code",
    units: profile.label,
    values,
    profile,
  };
}

export { boundedText, lowerProfile, profileFields };
