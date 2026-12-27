import { expect, test } from "bun:test";
import { signalConsumer } from "./_signal-consumer.ts";
import { type ExportGrant, exportEligibility, type NativeSpan } from "./signal-export.policy.ts";

const lastSample = 3;
const pins = {
  run: "scope",
  operation: "apply",
  subject: "artifact",
  version: 1,
  decision: "writer:4",
  checkpoint: "model-2",
  context: "context-3",
  route: "route-2",
  tokenizer: "tokens-1",
  template: "prompt-2",
  reference: "native-8",
};
const grant: ExportGrant = {
  ...pins,
  consumer: "sample-reader",
  allocation: "unit-1",
  purpose: "on-policy",
  split: "train",
  revoked: false,
  allowTokens: true,
  allowBehavior: true,
  behaviorRevision: "capture-2",
  vocabulary: 16,
};
const behavior: NonNullable<NativeSpan["behavior"]> = {
  checkpoint: pins.checkpoint,
  revision: "capture-2",
  sampled: [1, lastSample],
  logProbabilities: [-1, -2],
};
const span: NativeSpan = {
  ...pins,
  terminal: true,
  prompt: [0],
  generated: [1, lastSample],
  mask: [true, false],
  behavior,
};

test("only native evidence for the exact permitted policy and visible context can leave the reader", () => {
  const allowed = signalConsumer({ evidence: [grant, span] });
  expect(allowed).toEqual({ eligible: true, reference: span.reference });
  expect(exportEligibility(grant)).toEqual({ eligible: false, reason: "unverified-native-span" });
  for (const patch of [
    { split: "exam" },
    { revoked: true },
    { allowTokens: false },
    { allowBehavior: false },
  ]) {
    const result = exportEligibility({ ...grant, ...patch }, span);
    expect(result.eligible).toBe(false);
    expect(result).not.toHaveProperty("reference");
  }
  for (const patch of [
    { mask: [true] },
    { mask: [false, false] },
    { terminal: false },
    { route: "changed" },
    { version: 2 },
    { run: "foreign" },
    { tokenizer: "other" },
    { context: "other" },
    { prompt: [grant.vocabulary] },
    { generated: [-1, lastSample] },
  ]) {
    expect(exportEligibility(grant, { ...span, ...patch })).toMatchObject({
      reason: "unverified-native-span",
    });
  }
});

test("stale or misaligned behavior is not reconstructed from a valid demonstration span", () => {
  const outdated = { ...span, behavior: { ...behavior, revision: "capture-1" } };
  expect(signalConsumer({ evidence: [grant, outdated] })).toEqual({
    eligible: false,
    reason: "unverified-behavior",
  });
  for (const patch of [
    { checkpoint: "older" },
    { revision: "capture-1" },
    { sampled: [lastSample, 1] },
    { logProbabilities: [-1] },
    { logProbabilities: [Number.NaN, -1] },
    { logProbabilities: [1, -1] },
  ]) {
    const stale = { ...span, behavior: { ...behavior, ...patch } };
    expect(exportEligibility(grant, stale)).toEqual({ eligible: false, reason: "unverified-behavior" });
    expect(exportEligibility({ ...grant, purpose: "demonstration" }, stale).eligible).toBe(true);
  }
});
