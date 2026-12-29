import { expect, test } from "bun:test";
import { compileProgram, compileReactions, type EvidencePort, type Source } from "@seatd/program/reactions";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { verifiedPlan } from "../adapters/sqlite/_verified-plan.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import type { Observation } from "../run/evidence.policy.ts";
import { type Admission, replay } from "../run/reactions.policy.ts";
import { admission, binding, objective, rules, run } from "./_inspection.ts";

const sensor: Source = {
  name: "sensor",
  initial: { station: "" },
  reducers: [{ id: "select", when: "reading.inferred", patch: { station: "site" } }],
  rules: [
    { id: "start", when: "program.started", intent: { kind: "emit", port: "read.ready", reads: {} } },
    { id: "read", when: "read.ready", intent: { kind: "request", action: "read", reads: {} } },
    {
      id: "wake",
      when: "reading.inferred",
      intent: { kind: "emit", port: "verify.ready", reads: { station: "station" } },
    },
    {
      id: "confirm",
      when: "verify.ready",
      intent: { kind: "request", action: "verify", reads: { station: "station" } },
    },
    { id: "finish", when: "reading.verified", intent: { kind: "stop", disposition: "success" } },
  ],
};
const sensorGoal = {
  action: "read",
  timeoutMs: objective.timeoutMs,
  contract: {
    scope: "station",
    proof: "reading.verified",
    limit: 2,
    requiredReceipts: [{ action: "verify", outcome: "reading.verified" }],
    emits: { "verify.ready": { station: "string" }, "read.ready": {} },
    effects: {
      read: { input: {}, outcomes: { "reading.inferred": { site: "string", detail: "string" } } },
      verify: { input: { station: "string" }, outcomes: { "reading.verified": {} } },
    },
  },
} as const;

test("an inferred reading wakes verification with only the selected field and cannot certify itself", () => {
  const bypass: Source = {
    ...sensor,
    rules: sensor.rules.map((rule): Source["rules"][number] => {
      if (rule.when === "verify.ready") {
        return { ...rule, intent: { kind: "stop", disposition: "success" } };
      }
      return rule;
    }),
  };
  expect(() => compileProgram(bypass, sensorGoal)).toThrow("missing independent proof");
  using db = new WorkflowStore(":memory:");
  const journal = new ReactionStore(db);
  const plan = verifiedPlan(compileProgram(sensor, sensorGoal));
  journal.admit({ ...admission, plan, objective: plan.objective }, 1);
  const step = { at: 2, input: { kind: "reduce" } } as const;
  const dispatch = { at: 2, input: { kind: "dispatch", binding } } as const;
  journal.commit(run, 0, step);
  const read = journal.commit(run, 1, dispatch)?.request;
  if (!read) {
    throw new Error("Missing sensor request");
  }
  const inferred = {
    request: read,
    application: "prediction",
    outcome: "reading.inferred",
    fields: { site: "north", detail: "unselected" },
  };
  journal.commit(run, 2, { at: 2, input: { kind: "receipt", receipt: inferred } });
  const wake = journal.commit(run, journal.read(run).revision, step);
  expect(wake).toMatchObject({
    phase: "committed",
    values: { station: "north" },
    microsteps: [
      { port: "read.ready" },
      { from: "reading.inferred", port: "verify.ready", payload: { station: "north" } },
    ],
    request: { action: "verify" },
  });
  expect(wake?.proof).toBeUndefined();
  const request = journal.commit(run, journal.read(run).revision, dispatch)?.request;
  if (!request) {
    throw new Error("Missing verification request");
  }
  expect(request.payload).not.toContain("unselected");
  const { revision } = journal.read(run);
  expect(() =>
    journal.commit(run, revision, { at: 2, input: { kind: "receipt", receipt: { ...inferred, request } } }),
  ).toThrow("Unexpected outcome");
  const receipt = { request, application: "confirmation", outcome: "reading.verified", fields: {} };
  journal.commit(run, revision, { at: 2, input: { kind: "receipt", receipt } });
  journal.commit(run, revision + 1, step);
  expect(replay(journal.history(run))).toMatchObject({
    disposition: "success",
    proof: "confirmation",
    microsteps: [{ port: "read.ready" }, { port: "verify.ready", payload: { station: "north" } }],
  });
});

const requires: EvidencePort[] = [
  { id: "first", producer: "reader", generation: 1, after: [] },
  { id: "second", producer: "reader", generation: 1, after: ["first"] },
  { id: "third", producer: "other", generation: 1, after: ["second"] },
];

function program(ports: readonly EvidencePort[]): Admission {
  const goal = { ...objective, requires: ports };
  const plan = verifiedPlan(compileReactions("inspection", rules, { objective: goal }));
  return { ...admission, objective: plan.objective, plan };
}

function observation(
  id: string,
  isPositive: boolean,
): { at: number; input: { kind: "observe"; fact: Observation } } {
  let producer = "reader";
  if (id === "third") {
    producer = "other";
  }
  return {
    at: 2,
    input: {
      kind: "observe",
      fact: { id, isPositive, producer, generation: 1, version: 1, subject: "sample", reference: id },
    },
  };
}

test("hard predecessors cannot form a cycle; a direct producer can satisfy an alternative", () => {
  const left = { id: "a", producer: "feed", generation: 1, after: ["b"] };
  const right = { id: "b", producer: "feed", generation: 1, after: [], anyOf: ["a"] };
  expect(() => program([left, { ...right, after: ["a"] }])).toThrow("Closed evidence wait");
  expect(program([left, right]).plan.version).toBe(2);
  expect(program([left, { ...right, anyOf: ["a", "first"] }, ...requires]).plan.version).toBe(2);
});

test("capture ahead of the predecessor, reopen and release one request after exact coverage", () => {
  using dir = replayDirectory();
  const path = `${dir.path}/observations.sqlite`;
  {
    using db = new WorkflowStore(path);
    const journal = new ReactionStore(db);
    journal.admit(program(requires), 1);
    journal.capture(run, observation("third", true));
    journal.capture(run, observation("second", false));
    expect(() => journal.commit(run, 2, { input: { kind: "reduce" }, at: 2 })).toThrow("No ready");
    journal.capture(run, observation("first", true));
    journal.commit(run, journal.read(run).revision, { input: { kind: "reduce" }, at: 2 });
  }
  using db = new WorkflowStore(path);
  const journal = new ReactionStore(db);
  for (const id of ["second", "third"]) {
    journal.commit(run, journal.read(run).revision, { input: { kind: "reduce" }, at: 2 });
    expect(journal.read(run).cut.frontier?.consumed.at(-1)?.fact.id).toBe(id);
  }
  const { revision, cut } = journal.read(run);
  expect(cut.frontier?.consumed.map((c) => c.fact.isPositive)).toEqual([true, false, true]);
  expect(cut.request).toBeUndefined();
  journal.commit(run, revision, { input: { kind: "reduce" }, at: 2 });
  const { fact } = observation("third", true).input;
  journal.capture(run, {
    at: 2,
    input: {
      kind: "observe",
      fact: {
        reference: fact.reference,
        id: fact.id,
        isPositive: fact.isPositive,
        generation: fact.generation,
        producer: fact.producer,
        subject: fact.subject,
        version: fact.version,
      },
    },
  });
  expect(journal.read(run).revision).toBe(revision + 1);
  expect(() => journal.capture(run, observation("third", false))).toThrow("Conflicting");
  const claimed = journal.commit(run, revision + 1, { input: { kind: "dispatch", binding }, at: 2 });
  if (!claimed?.request) {
    throw new Error("missing request");
  }
  journal.commit(run, journal.read(run).revision, {
    input: {
      kind: "receipt",
      receipt: { request: claimed.request, application: "one", outcome: "check.passed" },
    },
    at: 2,
  });
  journal.commit(run, journal.read(run).revision, { input: { kind: "reduce" }, at: 2 });
  expect(replay(journal.history(run)).disposition).toBe("success");
});

test("foreign evidence does not move the cursor, and a gap expires without a request", () => {
  using db = new WorkflowStore(":memory:");
  const journal = new ReactionStore(db);
  journal.admit(program(requires), 1);
  const record = observation("first", true);
  expect(() =>
    journal.capture(run, {
      at: 2,
      input: { kind: "observe", fact: { ...record.input.fact, generation: 2 } },
    }),
  ).toThrow("Unmatched");
  journal.capture(run, observation("second", false));
  journal.commit(run, 1, { input: { kind: "expire" }, at: 101 });
  journal.commit(run, 2, { input: { kind: "reduce" }, at: 101 });
  const final = replay(journal.history(run));
  expect(final.request).toBeUndefined();
  expect(final.disposition).toBe("expired");
});
