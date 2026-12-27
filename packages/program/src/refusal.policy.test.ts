import { expect, test } from "bun:test";
import { refusalFor, routeAction } from "./authority.policy.ts";
import type { Route, Source } from "./program-data.types.ts";
import { compileProgram, verifyReactions } from "./reactions.policy.ts";

const published = "Published";
const denied = "Denied";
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
  const plan = compileProgram(source);
  expect(routeAction(plan.objective, "publish")).toBeUndefined();
  expect(refusalFor(plan.objective, "publish")).toEqual({
    event: denied,
    payload: { reason: "forbidden", action: "publish" },
  });
  expect(verifyReactions(JSON.parse(JSON.stringify(plan)), plan.objective)).toEqual(plan);
  expect(() => compileProgram(source, { ...plan.objective, routes: [] })).toThrow(
    "omits declared prohibition",
  );
});

test("unknown events, proof events, false receipt claims and unbound payloads cannot implement refusals", () => {
  for (const refusal of ["Absent", published]) {
    expect(() => compileProgram({ ...source, routes: [{ ...veto, refusal }] })).toThrow(
      "invalid contracted refusal",
    );
  }
  expect(() =>
    compileProgram({ ...source, requiredReceipts: [{ action: "publish", outcome: denied }] }),
  ).toThrow("invalid contracted refusal");
  expect(() =>
    compileProgram({
      ...source,
      effects: { publish: { input: {}, outcomes: { [published]: {}, [denied]: { reference: "string" } } } },
    }),
  ).toThrow("unsupported refusal payload");
  expect(() => compileProgram({ ...source, rules: source.rules.slice(0, 2) })).toThrow(
    "Denied: missing resolution",
  );
});
