import { expect, test } from "bun:test";
import { type ExportGrant, exportEligibility, type NativeSpan } from "./signal-export.policy.ts";

const pins = {
  run: "scope", operation: "apply", subject: "artifact", version: 1,
  decision: "writer:4", checkpoint: "model-2", context: "context-3", route: "route-2",
  tokenizer: "tokens-1", template: "prompt-2", reference: "native-8",
};
const grant: ExportGrant = {
  ...pins, consumer: "sample-reader", allocation: "unit-1", purpose: "on-policy", split: "train",
  revoked: false, allowTokens: true, allowBehavior: true, behaviorRevision: "capture-2", vocabulary: 16,
};
const behavior = { checkpoint: pins.checkpoint, revision: "capture-2", sampled: [1, 3], logProbabilities: [-1, -2] };
const span: NativeSpan = { ...pins, terminal: true, prompt: [0], generated: [1, 3], mask: [true, false], behavior };

test("only native evidence for the exact permitted policy and visible context can leave the reader", () => {
  expect(exportEligibility(grant, span)).toEqual({ eligible: true, reference: span.reference });
  expect(exportEligibility(grant)).toEqual({ eligible: false, reason: "unverified-native-span" });
  for (const patch of [{ split: "exam" }, { revoked: true }, { allowTokens: false }, { allowBehavior: false }]) {
    const result = exportEligibility({ ...grant, ...patch }, span);
    expect(result.eligible).toBe(false);
    expect(result).not.toHaveProperty("reference");
  }
  for (const patch of [
    { mask: [true] }, { mask: [false, false] }, { terminal: false }, { route: "changed" }, { version: 2 }, { run: "foreign" },
    { tokenizer: "other" }, { context: "other" }, { prompt: [16] }, { generated: [-1, 3] },
  ]) {
    expect(exportEligibility(grant, { ...span, ...patch })).toMatchObject({ reason: "unverified-native-span" });
  }
});

test("stale or misaligned behavior is not reconstructed from a valid demonstration span", () => {
  for (const patch of [
    { checkpoint: "older" }, { revision: "capture-1" }, { sampled: [3, 1] },
    { logProbabilities: [-1] }, { logProbabilities: [Number.NaN, -1] }, { logProbabilities: [1, -1] },
  ]) {
    const stale = { ...span, behavior: { ...behavior, ...patch } };
    expect(exportEligibility(grant, stale)).toEqual({ eligible: false, reason: "unverified-behavior" });
    expect(exportEligibility({ ...grant, purpose: "demonstration" }, stale).eligible).toBe(true);
  }
});
