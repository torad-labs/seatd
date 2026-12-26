import { expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { profile } from "./tap-fields.sqlite.ts";

const plain = { id: "reader", revision: 1, reader: "observer", fields: ["receipt.outcome"], retention: 1 };
const decision = { kind: "assignment", role: "operator", checkpoint: "round-1" };
const grants = ["id", "actor", "role", "checkpoint"].map((name) => `annotation.fields.${name}`);
const base: typeof plain = {
  ...plain,
  fields: [...plain.fields, "annotation.fields.level", "receipt.fields.level", ...grants],
};
const signal = {
  id: "level",
  action: "measure",
  source: "annotation" as const,
  kind: "meter",
  field: "annotation.fields.level",
  values: [{ when: true, label: "high", value: 0 }],
  units: "points",
};
const required: typeof signal & { decision: typeof decision; required: true } = {
  ...signal,
  decision,
  required: true,
};
const outcome = {
  id: "finish",
  action: "measure",
  source: "receipt" as const,
  field: "receipt.outcome",
  values: [{ when: "done", label: "closed" }],
  units: "state",
};

test("plain observation grants retain their original pinned bytes", () => {
  expect(JSON.stringify(profile(plain))).toBe(JSON.stringify(plain));
  expect(() => profile({ ...plain, inferred: true })).toThrow();
});

test("channel order cannot alter a pin and a numeric zero survives independently of a label", () => {
  const pinned = profile({ ...base, signals: [required, outcome] });
  expect(pinned.signals).toEqual([outcome, required]);
  expect(JSON.stringify(profile({ ...base, signals: [outcome, required] }))).toBe(JSON.stringify(pinned));
  expect(() => profile({ ...base, signals: [signal, required] })).toThrow();
});

test("matching preserves scalar types but forbids duplicate predicates", () => {
  const values = [
    { when: true, label: "flag" },
    { when: "true", label: "word" },
    { when: 1, label: "count" },
  ];
  const rule = { ...signal, values };
  expect(profile({ ...base, signals: [rule] }).signals).toEqual([rule]);
  const duplicate = [...values, { when: true, label: "other" }];
  expect(() => profile({ ...base, signals: [{ ...signal, values: duplicate }] })).toThrow();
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
    expect(() => profile({ ...base, signals: [{ ...signal, ...patch }] })).toThrow();
  }
  const missingKind = { ...outcome, source: "annotation" as const, field: signal.field };
  expect(() => profile({ ...base, signals: [missingKind] })).toThrow();
  expect(() => profile({ ...base, signals: [{ ...outcome, kind: "inferred" }] })).toThrow();
  for (const field of ["receipt.served", "values.level", "selection.decision", "receipt.fields.token"]) {
    expect(() => profile({ ...plain, fields: [field], signals: [{ ...outcome, field }] })).toThrow();
  }
});

test("typed receipt findings accept booleans and outcome names accept strings only", () => {
  const field = "receipt.findings.complete";
  const finding = { ...outcome, field, values: signal.values };
  expect(profile({ ...plain, fields: [field], signals: [finding] }).signals).toEqual([finding]);
  expect(() => profile({ ...plain, fields: [field], signals: [{ ...outcome, field }] })).toThrow();
  expect(() => profile({ ...plain, signals: [{ ...outcome, values: signal.values }] })).toThrow();
});

test("decision attribution grants are explicit and required objectives need numeric mappings", () => {
  for (const denied of grants) {
    const fields = base.fields.filter((field) => field !== denied);
    expect(() => profile({ ...base, fields, signals: [required] })).toThrow();
  }
  const invalid: readonly JsonObject[] = [
    { ...signal, required: true },
    { ...required, required: false },
    { ...required, values: outcome.values },
    { ...required, decision: { ...decision, role: "" } },
    { ...required, decision: { ...decision, actor: "other" } },
  ];
  for (const rule of invalid) {
    expect(() => profile({ ...base, signals: [rule] })).toThrow();
  }
});

test("an approved field in another profile cannot satisfy a missing grant", () => {
  expect(profile({ ...base, signals: [signal] }).signals).toEqual([signal]);
  expect(() => profile({ ...plain, signals: [signal] })).toThrow();
  expect(() => profile({ ...plain, signals: [{ ...outcome, units: "  " }] })).toThrow();
  expect(() => profile({ ...plain, signals: [{ ...outcome, action: "read\0" }] })).toThrow();
});

test("empty, oversized or non-finite mappings cannot be pinned", () => {
  const excessive = 33;
  const many = Array.from({ length: excessive }, (_, when) => ({ when, label: "seen" }));
  const channels = many.map(({ when }) => ({ ...signal, id: `channel-${when}` }));
  expect(() => profile({ ...base, signals: channels })).toThrow();
  for (const values of [[], many, [{ when: false, label: "seen", value: Number.POSITIVE_INFINITY }]]) {
    expect(() => profile({ ...base, signals: [{ ...signal, values }] })).toThrow();
  }
});
