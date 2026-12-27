import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { ReactionTapDelta, SignalRecipient } from "./signals.types.ts";

const MIN_REPLICATIONS = 2;
const PERCENT = 100;
const matchedKeys = [
  "start",
  "tasks",
  "sampling",
  "conditions",
  "diagnostic",
  "interactions",
  "updates",
  "expected",
];

function named(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function positiveCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function hits(value: unknown, expected: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= expected;
}

function gain(arm: JsonObject, learners: Set<string>): number | undefined {
  const { learner, expected, before, after, cost } = arm;
  if (
    !named(learner) ||
    learners.has(learner) ||
    !positiveCount(expected) ||
    arm.evaluated !== expected ||
    !hits(before, expected) ||
    !hits(after, expected) ||
    typeof cost !== "number" ||
    !Number.isFinite(cost) ||
    cost < 0
  ) {
    return undefined;
  }
  learners.add(learner);
  return (after - before) / expected;
}

function pairedGain(pair: JsonValue, panel: JsonObject, learners: Set<string>): number | undefined {
  if (!isJsonObjectValue(pair)) {
    return undefined;
  }
  const { authored, control } = pair;
  if (
    !(isJsonObjectValue(authored) && isJsonObjectValue(control)) ||
    authored.recipe !== panel.recipe ||
    control.recipe !== panel.reference ||
    authored.start !== panel.checkpoint ||
    authored.diagnostic !== panel.diagnostic ||
    !named(authored.tasks) ||
    !named(authored.sampling) ||
    !named(authored.conditions) ||
    !positiveCount(authored.interactions) ||
    !positiveCount(authored.updates) ||
    matchedKeys.some((key) => authored[key] !== control[key])
  ) {
    return undefined;
  }
  const trial = gain(authored, learners);
  const baseline = gain(control, learners);
  if (trial === undefined || baseline === undefined) {
    return undefined;
  }
  return trial - baseline;
}

function measured(panel: JsonObject): number | undefined {
  const { pairs, reference, diagnostic, uncertainty } = panel;
  if (
    !named(reference) ||
    reference === panel.recipe ||
    !named(diagnostic) ||
    !Array.isArray(pairs) ||
    pairs.length < MIN_REPLICATIONS ||
    typeof uncertainty !== "number" ||
    !Number.isFinite(uncertainty) ||
    uncertainty < 0 ||
    panel.qualityPassed !== true
  ) {
    return undefined;
  }
  const seeds = new Set<string>();
  const learners = new Set<string>();
  let sum = 0;
  for (const pair of pairs) {
    if (!(isJsonObjectValue(pair) && named(pair.seed)) || seeds.has(pair.seed)) {
      return undefined;
    }
    seeds.add(pair.seed);
    const difference = pairedGain(pair, panel, learners);
    if (difference === undefined) {
      return undefined;
    }
    sum += difference;
  }
  return (PERCENT * sum) / pairs.length;
}

// The subscriber already checked the issuer, suite and decision eligibility.
// Only the independent training panel can attest quality for the pinned design.
// Neither a player's score nor an exam report is a transfer comparison.
function transferValue(delta: ReactionTapDelta, author: SignalRecipient): number | undefined {
  const { fields } = delta;
  const raw = fields["receipt.fields.comparison"];
  if (
    fields["input.kind"] !== "receipt" ||
    (fields.split !== "train" && fields.split !== "training") ||
    !named(raw) ||
    !named(fields.subject) ||
    !named(fields.operation) ||
    author.path === "contributor"
  ) {
    return undefined;
  }
  let panel: JsonValue;
  try {
    panel = JSON.parse(raw);
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    return undefined;
  }
  if (
    !isJsonObjectValue(panel) ||
    panel.split !== fields.split ||
    panel.recipe !== fields.subject ||
    panel.operation !== fields.operation ||
    panel.version !== fields.version ||
    panel.decision !== author.id ||
    panel.role !== author.role ||
    panel.checkpoint !== author.checkpoint
  ) {
    return undefined;
  }
  return measured(panel);
}

export { transferValue };
