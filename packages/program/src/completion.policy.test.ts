import { expect, test } from "bun:test";
import { compile } from "./_compiler.ts";
import type { Controller, Source } from "./program-data.types.ts";
import { verifyBatch, verifyReactions } from "./reactions.policy.ts";

const publish: Controller = {
  id: "done",
  when: "published",
  intent: { kind: "stop", disposition: "success" },
};
const release: Source = {
  name: "release",
  initial: {},
  reducers: [],
  limit: 3,
  endpoint: {
    actions: ["prepare", "export", "coverage"],
    cleanupMs: 20,
    template: { id: "writer", adapter: "local", argv: ["writer"], workspace: "isolated", cwd: "/output" },
    catalog: { adapter: "local", revision: "1" },
  },
  effects: {
    prepare: { input: {}, outcomes: { manifest: {} } },
    coverage: { input: {}, outcomes: { covered: {}, missing: {} } },
    export: { input: {}, outcomes: { exported: { reference: "string" } } },
  },
  requiredReceipts: [
    { action: "coverage", outcome: "covered" },
    { action: "export", outcome: "exported" },
  ],
  members: [
    { id: "left", subject: "sample" },
    { id: "right", subject: "control" },
  ],
  emits: { published: {} },
  rules: [
    { id: "start", when: "program.started", intent: { kind: "request", action: "prepare", reads: {} } },
    { id: "measure", when: "manifest", intent: { kind: "request", action: "coverage", reads: {} } },
    { id: "save", when: "covered", intent: { kind: "request", action: "export", reads: {} } },
    { id: "refuse", when: "missing", intent: { kind: "stop", disposition: "failure" } },
    { id: "close", when: "exported", intent: { kind: "emit", port: "published" } },
    publish,
  ],
};

test("rehashing a candidate without its export and receipt cannot replace the admission objective", () => {
  const original = compile("program", release);
  const { endpoint, effects } = release;
  if (!(endpoint && effects)) {
    throw new Error("Missing binding");
  }
  const { export: _removed, ...other } = effects;
  const weakened: Source = {
    ...release,
    effects: other,
    endpoint: { ...endpoint, actions: ["prepare", "coverage"] },
    requiredReceipts: [{ action: "coverage", outcome: "covered" }],
    rules: release.rules
      .filter((rule) => rule.when !== "exported")
      .map((rule) => {
        if (rule.when === "covered") {
          return { ...rule, intent: { kind: "emit", port: "published" } };
        }
        return rule;
      }),
  };
  const plan = compile("program", weakened);
  const candidate = JSON.stringify(plan);
  expect(Bun.CryptoHasher.hash("sha256", candidate, "hex")).not.toBe(
    Bun.CryptoHasher.hash("sha256", JSON.stringify(original), "hex"),
  );
  expect(verifyReactions(JSON.parse(candidate), plan.objective)).toEqual(plan);
  expect(() => verifyReactions(JSON.parse(candidate), original.objective)).toThrow(
    "exported: missing resolution",
  );
});

test("an alternate green path cannot discharge a required coverage or export with a manifest", () => {
  const original = compile("program", release);
  for (const [when, expected] of [
    ["manifest", "coverage"],
    ["covered", "export"],
  ] as const) {
    const bypass: Source = {
      ...release,
      rules: release.rules.map((rule) => {
        if (rule.when === when && rule.intent.kind === "request") {
          return {
            ...rule,
            intent: {
              kind: "match",
              branches: [
                {
                  guard: {
                    op: "eq",
                    left: { op: "event", path: ["skip"] },
                    right: { op: "lit", value: true },
                  },
                  intent: { kind: "emit", port: "published" },
                },
                { intent: rule.intent },
              ],
            },
          };
        }
        return rule;
      }),
    };
    expect(() => compile("program", bypass, original.objective)).toThrow(`requires ${expected} → `);
  }
  const keyed = {
    kind: "keyed" as const,
    id: "heads",
    keyField: "id",
    events: ["exported"],
    policy: "replace-by-key" as const,
  };
  expect(() => compile("program", { ...release, scopes: [keyed] }, original.objective)).toThrow(
    "MISSING_RECEIPT: exported → published",
  );
});

test("batch identity and membership survive admission, including the final member", () => {
  const plan = compile("program", release);
  const slots = release.members ?? [];
  const batch = { version: 1, capacity: 2, maxActions: 6, slots };
  expect(verifyBatch(plan, batch).slots).toEqual(slots);
  for (const changed of [
    slots.slice(0, 1),
    slots.toReversed(),
    [slots[0], { id: "right", subject: "substitute" }],
  ]) {
    expect(() => verifyBatch(plan, { ...batch, slots: changed })).toThrow("membership");
  }
});

test("startup is not an externally replayable keyed input", () => {
  const keyed = {
    kind: "keyed" as const,
    id: "heads",
    keyField: "subject",
    events: ["program.started"],
    policy: "replace-by-key" as const,
  };
  expect(() => compile("program", { ...release, scopes: [keyed] })).toThrow("startup cannot be redelivered");
});

test("an optional observation cannot replace a required label or a withdrawn publication grant", () => {
  const labels: Source = {
    name: "labels",
    initial: {},
    reducers: [],
    effects: {
      grade: { input: {}, outcomes: { labelled: {}, corrected: {} } },
      authorize: { input: {}, outcomes: { granted: {}, withdrawn: {} } },
    },
    requiredReceipts: [
      { action: "grade", outcome: "labelled" },
      { action: "authorize", outcome: "granted" },
    ],
    emits: { published: {} },
    rules: [
      { id: "open", when: "program.started", intent: { kind: "request", action: "grade", reads: {} } },
      { id: "next", when: "labelled", intent: { kind: "request", action: "authorize", reads: {} } },
      { id: "accept", when: "granted", intent: { kind: "emit", port: "published" } },
      { id: "revoke", when: "withdrawn", intent: { kind: "stop", disposition: "failure" } },
      { id: "change", when: "corrected", intent: { kind: "stop", disposition: "failure" } },
      publish,
    ],
  };
  const original = compile("program", labels);
  expect(original.objective.contract?.requiredReceipts).toEqual(labels.requiredReceipts);
  for (const when of ["corrected", "withdrawn"]) {
    const changed: Source = {
      ...labels,
      rules: labels.rules.map((rule) => {
        if (rule.when === when) {
          return { ...rule, intent: { kind: "emit", port: "published" } };
        }
        return rule;
      }),
    };
    expect(() => compile("program", changed, original.objective)).toThrow("MISSING_RECEIPT");
  }
});
