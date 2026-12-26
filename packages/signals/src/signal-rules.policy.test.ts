import { expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { channelContractDigest, parseSignalRules, parseSignalSubscription } from "./signal-rules.policy.ts";
import type { SignalRule } from "./signals.types.ts";

const decision = { kind: "assignment", role: "operator", checkpoint: "round-1" };
const grants: readonly string[] = ["id", "actor", "role", "checkpoint"].map(
  (name) => `annotation.fields.${name}`,
);
const baseFields: readonly string[] = [
  "receipt.outcome",
  "annotation.fields.level",
  "receipt.fields.level",
  ...grants,
];
const signal: SignalRule = {
  id: "level",
  action: "measure",
  source: "annotation",
  kind: "meter",
  field: "annotation.fields.level",
  values: [{ when: true, label: "high", value: 0 }],
  units: "points",
};
const required: SignalRule = {
  ...signal,
  decision,
  required: true,
};
const outcome: SignalRule = {
  id: "finish",
  action: "measure",
  source: "receipt",
  field: "receipt.outcome",
  values: [{ when: "done", label: "closed" }],
  units: "state",
};

test("channel order cannot alter a pin and a numeric zero survives independently of a label", () => {
  const first = parseSignalSubscription({
    run: "run-1",
    subscriber: "reader",
    revision: 1,
    fields: baseFields,
    retention: 16,
    signals: [required, outcome],
  });
  const second = parseSignalSubscription({
    run: "run-1",
    subscriber: "reader",
    revision: 1,
    fields: [...baseFields].reverse(),
    retention: 16,
    signals: [outcome, required],
  });
  expect(first.signals).toEqual([outcome, required]);
  expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  expect(() => parseSignalRules([signal, required], baseFields)).toThrow("Duplicate signal channel");
});

test("channel contract digest ignores required flag and mapping order", () => {
  const [optionalRule] = parseSignalRules(
    [
      {
        ...signal,
        decision,
        values: [
          { when: false, label: "low", value: 0 },
          { when: true, label: "high", value: 1 },
        ],
      },
    ],
    baseFields,
  );
  const [requiredRule] = parseSignalRules(
    [
      {
        ...signal,
        decision,
        required: true,
        values: [
          { when: true, label: "high", value: 1 },
          { when: false, label: "low", value: 0 },
        ],
      },
    ],
    baseFields,
  );
  if (optionalRule === undefined || requiredRule === undefined) {
    throw new Error("Expected parsed signal rules");
  }
  expect(channelContractDigest(optionalRule)).toBe(channelContractDigest(requiredRule));
});

test("matching preserves scalar types and forbids duplicate predicates", () => {
  const values = [
    { when: true, label: "flag" },
    { when: "true", label: "word" },
    { when: 1, label: "count" },
  ];
  const rule = { ...signal, values };
  expect(parseSignalRules([rule], baseFields)).toEqual([rule]);
  const duplicate = [...values, { when: true, label: "other" }];
  expect(() => parseSignalRules([{ ...signal, values: duplicate }], baseFields)).toThrow(
    "Duplicate signal match",
  );
});

test("only the declared, granted evidence class can supply the signal", () => {
  const patches: readonly JsonObject[] = [
    { source: "inferred" },
    { evidence: "verified" },
    { field: "annotation.fields.other" },
    { field: "receipt.fields.level" },
    { kind: null },
    { kind: decision.kind, decision },
    { values: [{ when: true, label: "seen", actor: "spoof" }] },
  ];
  for (const patch of patches) {
    expect(() => parseSignalRules([{ ...signal, ...patch }], baseFields)).toThrow();
  }
  const missingKind = { ...outcome, source: "annotation" as const, field: signal.field };
  expect(() => parseSignalRules([missingKind], baseFields)).toThrow();
  expect(() => parseSignalRules([{ ...outcome, kind: "inferred" }], baseFields)).toThrow();
  for (const field of ["receipt.served", "values.level", "selection.decision", "receipt.fields.token"]) {
    expect(() => parseSignalRules([{ ...outcome, field }], [field])).toThrow();
  }
});

test("typed receipt findings accept booleans and outcome names accept strings only", () => {
  const field = "receipt.findings.complete";
  const finding = { ...outcome, field, values: signal.values };
  expect(parseSignalRules([finding], [field])).toEqual([finding]);
  expect(() => parseSignalRules([{ ...outcome, field }], [field])).toThrow();
  expect(() => parseSignalRules([{ ...outcome, values: signal.values }], ["receipt.outcome"])).toThrow();
});

test("decision attribution grants are explicit and required objectives need numeric mappings", () => {
  for (const denied of grants) {
    const fields = baseFields.filter((field) => field !== denied);
    expect(() => parseSignalRules([required], fields)).toThrow();
  }
  const invalid: readonly JsonObject[] = [
    { ...signal, required: true },
    { ...required, required: false },
    { ...required, values: outcome.values },
    { ...required, decision: { ...decision, role: "" } },
    { ...required, decision: { ...decision, actor: "other" } },
  ];
  for (const rule of invalid) {
    expect(() => parseSignalRules([rule], baseFields)).toThrow();
  }
});

test("empty, oversized, private or non-finite mappings cannot be pinned", () => {
  const excessive = 33;
  const many = Array.from({ length: excessive }, (_, when) => ({ when, label: "seen" }));
  const channels = many.map(({ when }) => ({ ...signal, id: `channel-${when}` }));
  expect(() => parseSignalRules(channels, baseFields)).toThrow();
  for (const values of [[], many, [{ when: false, label: "seen", value: Number.POSITIVE_INFINITY }]]) {
    expect(() => parseSignalRules([{ ...signal, values }], baseFields)).toThrow();
  }
  expect(() => parseSignalRules([signal], ["receipt.outcome"])).toThrow();
  expect(() => parseSignalRules([{ ...outcome, units: "  " }], ["receipt.outcome"])).toThrow();
  expect(() => parseSignalRules([{ ...outcome, action: "read\0" }], ["receipt.outcome"])).toThrow();
});
