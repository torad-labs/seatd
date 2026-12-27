import { expect, test } from "bun:test";
import { compile } from "./_compiler.ts";
import { refusalFor, routeAction } from "./authority.policy.ts";
import type { Route, Source } from "./program-data.types.ts";
import { verifyReactions } from "./reactions.policy.ts";

const published = "Published";
const denied = "Denied";
const recorded = "Recorded";
const veto: Route = { action: "publish", forbid: true, refusal: denied };
const source: Source = {
  name: "delivery",
  initial: {},
  reducers: [],
  routes: [veto],
  effects: {
    publish: { input: {}, outcomes: { [published]: {}, [denied]: { reason: "string", action: "string" } } },
  },
  rules: [
    { id: "open", when: "program.started", intent: { kind: "request", action: "publish", reads: {} } },
    { id: "yes", when: published, intent: { kind: "stop", disposition: "success" } },
    { id: "no", when: denied, intent: { kind: "stop", disposition: "failure" } },
  ],
};

test("a veto can emit only its declared refusal, never an application receipt", () => {
  expect(() => compile("program", source)).toThrow("UNREACHABLE_PROOF");
  const recover: Source = {
    ...source,
    effects: { ...source.effects, archive: { input: {}, outcomes: { [recorded]: {} } } },
    rules: [
      { id: "open", when: "program.started", intent: { kind: "request", action: "publish", reads: {} } },
      { id: "unavailable", when: published, intent: { kind: "stop", disposition: "failure" } },
      { id: "archive", when: denied, intent: { kind: "request", action: "archive", reads: {} } },
      { id: "recorded", when: recorded, intent: { kind: "stop", disposition: "success" } },
    ],
  };
  const plan = compile("program", recover);
  expect(routeAction(plan.objective, "publish")).toBeUndefined();
  expect(refusalFor(plan.objective, "publish")).toEqual({
    event: denied,
    payload: { reason: "forbidden", action: "publish" },
  });
  expect(verifyReactions(JSON.parse(JSON.stringify(plan)), plan.objective)).toEqual(plan);
  expect(() => compile("program", recover, { ...plan.objective, routes: [] })).toThrow(
    "omits declared prohibition",
  );
});

test("unknown events, proof events, false receipt claims and unbound payloads cannot implement refusals", () => {
  for (const refusal of ["Absent", published]) {
    expect(() => compile("program", { ...source, routes: [{ ...veto, refusal }] })).toThrow(
      "invalid contracted refusal",
    );
  }
  expect(() =>
    compile("program", { ...source, requiredReceipts: [{ action: "publish", outcome: denied }] }),
  ).toThrow("invalid contracted refusal");
  expect(() =>
    compile("program", {
      ...source,
      effects: { publish: { input: {}, outcomes: { [published]: {}, [denied]: { reference: "string" } } } },
    }),
  ).toThrow("unsupported refusal payload");
  expect(() => compile("program", { ...source, rules: source.rules.slice(0, 2) })).toThrow(
    "Denied: missing resolution",
  );
});

test("a forbidden primary success may be replaced by a reachable archive success", () => {
  const fallback: Source = {
    ...source,
    effects: { ...source.effects, archive: { input: {}, outcomes: { [recorded]: {} } } },
    rules: [
      ...source.rules.filter((rule) => rule.when !== denied),
      { id: "archive", when: denied, intent: { kind: "request", action: "archive", reads: {} } },
      { id: "recorded", when: recorded, intent: { kind: "stop", disposition: "success" } },
    ],
  };
  const plan = compile("program", fallback);
  expect(verifyReactions(JSON.parse(JSON.stringify(plan)), plan.objective)).toEqual(plan);
  expect(plan.bank[published]?.intent).toMatchObject({ disposition: "success" });
  expect(plan.bank[recorded]?.intent).toMatchObject({ disposition: "success" });
  expect(() => compile("program", source)).toThrow("UNREACHABLE_PROOF");
  expect(() =>
    compile("program", { ...fallback, requiredReceipts: [{ action: "publish", outcome: published }] }),
  ).toThrow("MISSING_RECEIPT");
});
