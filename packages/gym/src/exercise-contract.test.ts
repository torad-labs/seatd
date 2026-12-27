import { expect, test } from "bun:test";
import { expr } from "@seatd/program/expr";
import { fragment } from "@seatd/program/fragments";
import { program, type Source } from "@seatd/program/program";
import { compileProgram, verifyBatch, verifyReactions } from "@seatd/program/reactions";
import { input, production, result, review } from "./_exercise.ts";
import { gymConsumer } from "./_gym-consumer.ts";
import type { Rule } from "./binding.ts";

const members = [{ id: "entry", subject: "sample" }];
const participant = program({
  name: "participant",
  caps: [production],
  rules: review,
  requiredReceipts: [{ action: production.actions.inspect.key, outcome: "report" }],
  members,
  specs: [
    {
      name: "coverage",
      isSealed: true,
      observes: [input.name, result.name],
      initial: "empty",
      successStates: ["covered"],
      state: {},
      states: {
        empty: { kind: "cold", on: { [input.name]: "checking" } },
        checking: { kind: "hot", on: { [result.name]: "covered" } },
        covered: { kind: "cold" },
      },
    },
  ],
});

function campaign(source: Source): Source {
  const trial = gymConsumer({ exerciseName: "document", participant: fragment("work", source) });
  const start: Rule = {
    id: "open",
    when: "program.started",
    emits: [trial.open.name],
    ports: { [trial.open.name]: trial.open.schema },
    intent: { kind: "emit", port: trial.open.name, payload: { subject: expr.event("subject") } },
  };
  return program({
    ...trial,
    name: "campaign",
    rules: [
      start,
      ...trial.rules,
      { id: "end", when: trial.graded.name, intent: { kind: "stop", disposition: "success" } },
      { id: "gap", when: trial.incomplete.name, intent: { kind: "stop", disposition: "failure" } },
    ],
  });
}

test("an exercise remaps mandatory receipts and monitors without weakening the parent manifest", () => {
  const source = campaign(participant);
  const plan = compileProgram(source);
  expect(plan.objective.contract?.requiredReceipts).toEqual([
    { action: "fixture.inspect", outcome: "report" },
  ]);
  expect(plan.objective.contract?.members).toEqual(members);
  expect(plan.objective.contract?.emits?.["document.Finding"]).toEqual(result.schema);
  expect(plan.specs?.find((monitor) => monitor.name === "document.coverage")).toMatchObject({
    observes: ["document.Candidate", "document.Finding"],
  });
  expect(verifyReactions(JSON.parse(JSON.stringify(plan)), plan.objective)).toEqual(plan);
  expect(JSON.stringify(plan)).not.toContain("real-command");
  expect(() =>
    verifyBatch(plan, {
      version: 1,
      slots: [{ id: "foreign", subject: "sample" }],
      capacity: 1,
      maxActions: 64,
    }),
  ).toThrow("membership");
  const bypass = source.rules.map((rule) => {
    if (rule.when !== "document.Candidate" || rule.intent.kind !== "request") {
      return rule;
    }
    return {
      ...rule,
      emits: ["document.Finding"],
      intent: {
        kind: "match" as const,
        branches: [
          {
            guard: expr.eq(expr.event("subject"), expr.lit("skip")),
            intent: { kind: "emit" as const, port: "document.Finding", payload: { answer: expr.lit(true) } },
          },
          { intent: rule.intent },
        ],
      },
    };
  });
  expect(() => compileProgram({ ...source, rules: bypass }, plan.objective)).toThrow("MISSING_RECEIPT");
});

test("unsupported delegation, unbound receipts and a forged effect shape cannot enter an exercise", () => {
  expect(() => campaign({ ...participant, realmPolicy: { grants: [] } })).toThrow("host");
  expect(() =>
    campaign({
      ...participant,
      requiredReceipts: [{ action: production.actions.inspect.key, outcome: "not-produced" }],
    }),
  ).toThrow("Missing required replacement receipt");
  expect(() =>
    campaign({
      ...participant,
      effects: { [production.actions.inspect.key]: { input: {}, outcomes: { report: {} } } },
    }),
  ).toThrow("does not match");
});

test("keyed scopes and wake schemas retain their local identities after substitution", () => {
  const noteSchema = "Note";
  const acknowledged = "Acknowledged";
  const wake: Rule = {
    ...review[0],
    wakes: [acknowledged],
    intent: { kind: "awakeable", port: acknowledged, deadlineMs: 100, onExpire: review[0].intent },
  };
  const scoped = gymConsumer({
    exerciseName: "nested",
    participant: {
      ...participant,
      rules: [wake, { ...review[0], id: "retry", when: acknowledged }, review[1]],
      schemas: { [noteSchema]: "string" },
      awakeables: { [acknowledged]: { id: "string" } },
      scopes: [
        { id: "docs", kind: "keyed", policy: "replace-by-key", events: [acknowledged], keyField: "id" },
      ],
    },
  });
  expect(scoped.scopes).toMatchObject([{ id: "nested.docs", events: ["nested.Acknowledged"] }]);
  expect(scoped.schemas).toEqual({ [noteSchema]: "string" });
  expect(scoped.awakeables).toEqual({ "nested.Acknowledged": { id: "string" } });
  expect(scoped.rules.find((rule) => rule.when === "nested.Acknowledged")).toMatchObject({
    intent: { action: "fixture.inspect" },
  });
});

test("a participant veto survives local substitution, including after an alias", () => {
  const action = production.actions.inspect.key;
  expect(() => campaign({ ...participant, routes: [{ action, forbid: true }] })).toThrow("Forbidden");
  expect(() =>
    campaign({
      ...participant,
      routes: [
        { action, redirect: "alias.inspect" },
        { action: "alias.inspect", forbid: true },
      ],
    }),
  ).toThrow("Forbidden");
  const source = campaign({
    ...participant,
    routes: [{ action, intercept: "fixture.inspect" }],
  });
  expect(compileProgram(source).objective.contract?.requiredReceipts).toEqual([
    { action: "fixture.inspect", outcome: "report" },
  ]);
});
