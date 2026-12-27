import { expect, test } from "bun:test";
import { cap } from "@seatd/program/capabilities";
import { on, program } from "@seatd/program/program";
import {
  type ClusterSpec,
  type Exit,
  compileProgram,
  compileReactions,
  type ProgramPlan,
  type SpecMonitor,
} from "@seatd/program/reactions";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { admission, objective, rules, run } from "../composition/_inspection.ts";
import { replayProgram } from "./_replay-program.ts";
import { launch } from "./program.service.ts";
import type { Admission, AwakeableRecord, Cut, Input } from "./reactions.types.ts";

const timeoutMs = 10_000;
const windowMs = 100;
const loaded = "Loaded";
const sampled = "Sampled";
const verified = "Verified";
const ready = "Ready";
const saved = "Saved";

function step(db: WorkflowStore, input: Input, at = 1): Cut {
  const journal = reactions(db);
  const { revision } = journal.read(run);
  const next = journal.commit(run, revision, { input, at });
  if (!next) {
    throw new Error("Unexpected competing writer");
  }
  return next;
}

function respond(db: WorkflowStore, outcome: string): void {
  const { binding } = reactions(db).admission(run);
  const { request } = step(db, { kind: "dispatch", binding });
  if (!request) {
    throw new Error("Missing operation");
  }
  step(db, { kind: "receipt", receipt: { request, application: outcome, outcome, fields: {} } });
}

function monitored(onExpire: Exit): ProgramPlan {
  const specs: SpecMonitor[] = [
    {
      name: "commit",
      observes: ["program.started", ready, saved],
      initial: "idle",
      state: {},
      successStates: ["confirmed"],
      states: {
        idle: { kind: "cold", on: { [ready]: "pending" } },
        pending: { kind: "hot", on: { [saved]: "confirmed" } },
        confirmed: { kind: "cold" },
      },
    },
  ];
  return compileProgram(
    program({
      name: "document",
      initial: {},
      reducers: [],
      specs,
      rules: [
        on({ id: "begin", when: "program.started" }, ({ request }) => request("prepare", {})),
        on({ id: "wait", when: ready }, ({ awakeable }) =>
          awakeable(saved, { deadlineMs: windowMs, onExpire }),
        ),
        ...(onExpire.kind === "emit" ? [
          on({ id: "timeout", when: "expired" }, ({ stop }) => stop("failure")),
        ] : []),
        on({ id: "finish", when: saved }, ({ stop }) => stop("success")),
      ],
    }),
    {
      action: "prepare",
      timeoutMs,
      specs,
      contract: {
        scope: "document",
        limit: 2,
        proof: saved,
        awakeables: { [saved]: {} },
        ...(onExpire.kind === "emit" && { emits: { expired: {} } }),
        effects: { prepare: { input: {}, outcomes: { [ready]: {} } } },
      },
    },
  );
}

function startWait(path: string, onExpire: Exit = { kind: "stop", disposition: "failure" }): Cut {
  using db = new WorkflowStore(path);
  const plan = monitored(onExpire);
  reactions(db).admit(launch({ plan, run, input: "document" }, "writer"), 0);
  step(db, { kind: "reduce" });
  respond(db, ready);
  return step(db, { kind: "reduce" });
}

function pendingWake(db: WorkflowStore): AwakeableRecord {
  const [wake] = Object.values(reactions(db).read(run).cut.awakeables ?? {});
  if (!wake) {
    throw new Error("No pending callback");
  }
  return wake;
}

test("a hot wait closes on the declared success witness after reopen", async () => {
  using root = replayDirectory();
  const path = `${root.path}/monitor.sqlite`;
  expect(startWait(path).monitors?.commit?.state).toBe("pending");
  using db = new WorkflowStore(path);
  const journal = reactions(db);
  const { token, deadline } = pendingWake(db);
  expect(step(db, { kind: "awake", token, payload: {} }, deadline - 1)).toMatchObject({
    disposition: "success",
    monitors: { commit: { state: "confirmed" } },
  });
  expect(await replayProgram(journal.history(run))).toEqual(journal.read(run).cut);
});

test("a hot wait closes on bounded failure after reopen", async () => {
  using root = replayDirectory();
  const path = `${root.path}/monitor.sqlite`;
  expect(startWait(path).monitors?.commit?.state).toBe("pending");
  using db = new WorkflowStore(path);
  const journal = reactions(db);
  const { token, deadline } = pendingWake(db);
  const failed = step(db, { kind: "expire" }, deadline);
  expect(failed).toMatchObject({
    disposition: "failure",
    monitors: { commit: { state: "pending" } },
    awakeables: { [token]: { status: "expired" } },
  });
  expect(failed.proofs).toBeUndefined();
  expect(() => step(db, { kind: "awake", token, payload: {} }, deadline + 1)).toThrow();
  expect(journal.read(run).cut).toEqual(failed);
  expect(await replayProgram(journal.history(run))).toEqual(failed);
});

for (const route of [
  { intent: { kind: "stop", disposition: "exhausted" }, disposition: "exhausted" },
  { intent: { kind: "emit", port: "expired" }, disposition: "failure" },
] as const) {
  test(`a hot wait expires through ${route.intent.kind} without certifying the missing report`, async () => {
    using root = replayDirectory();
    const path = `${root.path}/expiry.sqlite`;
    startWait(path, route.intent);
    using db = new WorkflowStore(path);
    const journal = reactions(db);
    const { token, deadline } = pendingWake(db);
    const end = step(db, { kind: "expire" }, deadline);
    expect(end.disposition).toBe(route.disposition);
    expect(end.ruleFailure).toBeUndefined();
    expect(end.proofs).toBeUndefined();
    expect(end.awakeables?.[token]?.status).toBe("expired");
    if (route.intent.kind === "emit") {
      expect(end.microsteps?.at(-1)?.port).toBe("expired");
    }
    expect(() => step(db, { kind: "awake", token, payload: {} }, deadline + 1)).toThrow();
    expect(await replayProgram(journal.history(run))).toEqual(end);
  });
}

test("expiry retry consumes its own request and cannot renew the action allowance", async () => {
  using root = replayDirectory();
  const path = `${root.path}/retry.sqlite`;
  const initial = startWait(path, { kind: "request", action: "prepare", reads: {} });
  using db = new WorkflowStore(path);
  const journal = reactions(db);
  const { token, deadline } = pendingWake(db);
  const retry = step(db, { kind: "expire" }, deadline);
  expect(retry.phase).toBe("committed");
  expect(retry.remaining).toBe(0);
  expect(retry.request?.operation).not.toBe(initial.receipt?.request.operation);
  const { request } = step(db, { kind: "dispatch", binding: journal.admission(run).binding }, deadline);
  if (!request) {
    throw new Error("Missing retry");
  }
  step(db, { kind: "receipt", receipt: { request, application: "retry", outcome: ready, fields: {} } }, deadline);
  const waiting = step(db, { kind: "reduce" }, deadline);
  const next = Object.values(waiting.awakeables ?? {}).find((wake) => wake.status === "pending");
  if (!next) {
    throw new Error("Missing second wait");
  }
  expect(next.token).not.toBe(token);
  expect(() => step(db, { kind: "awake", token, payload: {} }, deadline + 1)).toThrow();
  const end = step(db, { kind: "expire" }, next.deadline);
  expect(end.disposition).toBe("exhausted");
  expect(end.ruleFailure).toBeUndefined();
  expect(journal.history(run).entries.filter(({ input }) => input.kind === "dispatch")).toHaveLength(2);
  expect(await replayProgram(journal.history(run))).toEqual(end);
});

function alternatives(hasPrerequisites: boolean): Admission {
  const requires = Object.entries({ lint: "review", review: "lint" }).map(([id, other]) => {
    const after: string[] = [];
    if (hasPrerequisites) {
      after.push(other);
    }
    return { id, producer: id, generation: 1, after, anyOf: [other] };
  });
  const goal = { ...objective, requires };
  return { ...admission, objective: goal, plan: compileReactions("approval", rules, { objective: goal }) };
}

for (const id of ["lint", "review"]) {
  test(`mutual alternatives reject hard cycles but accept an independent ${id} producer without a phantom sibling`, async () => {
    using db = new WorkflowStore(":memory:");
    const journal = reactions(db);
    expect(() => journal.admit(alternatives(true), 0)).toThrow("WAIT_CYCLE");
    journal.admit(alternatives(false), 0);
    const fact = {
      id,
      producer: id,
      generation: 1,
      version: 1,
      subject: admission.input,
      reference: id,
      isPositive: true,
    };
    journal.capture(run, { at: 1, input: { kind: "observe", fact } });
    journal.capture(run, { at: 1, input: { kind: "observe", fact } });
    const joined = step(db, { kind: "reduce" });
    expect(joined.phase).toBe("pending");
    expect(joined.frontier?.consumed.map((entry) => entry.fact.id)).toEqual([id]);
    step(db, { kind: "reduce" });
    const { request } = step(db, { kind: "dispatch", binding: admission.binding });
    if (!request) {
      throw new Error("Missing inspection");
    }
    step(db, { kind: "receipt", receipt: { request, application: id, outcome: "check.passed" } });
    expect(step(db, { kind: "reduce" }).disposition).toBe("success");
    expect(await replayProgram(journal.history(run))).toEqual(journal.read(run).cut);
  });
}

function borrowed(): ProgramPlan {
  const caps = [
    cap.service("shared", {
      mode: "shared-service",
      revision: "stable",
      capacity: 2,
      queue: 1,
      actions: ["load", "sample", "verify"],
    }),
  ];
  const members = {
    caps: ["shared"],
    wires: [],
    drainOrder: ["shared"],
    budget: { maxActions: 1, timeoutMs },
  };
  const clusters: ClusterSpec[] = [
    { ...members, name: "first", ruleIds: ["sample"] },
    { ...members, name: "second", ruleIds: ["verify"] },
  ];
  return compileProgram(
    program({
      name: "study",
      initial: {},
      reducers: [],
      caps,
      clusters,
      rules: [
        on({ id: "root", when: "program.started" }, ({ request }) => request("shared.load", {})),
        on({ id: "sample", when: loaded }, ({ request }) => request("shared.sample", {})),
        on({ id: "verify", when: sampled }, ({ request }) => request("shared.verify", {})),
        on({ id: "done", when: verified }, ({ stop }) => stop("success")),
      ],
    }),
    {
      caps,
      clusters,
      timeoutMs,
      action: "shared.load",
      contract: {
        scope: "study",
        limit: 3,
        proof: verified,
        effects: {
          "shared.load": { input: {}, outcomes: { [loaded]: {} } },
          "shared.sample": { input: {}, outcomes: { [sampled]: {} } },
          "shared.verify": { input: {}, outcomes: { [verified]: {} } },
        },
      },
    },
  );
}

test("a root request uses one root action, leaving both shared borrowers their own allowance", async () => {
  using root = replayDirectory();
  const path = `${root.path}/study.sqlite`;
  {
    using db = new WorkflowStore(path);
    reactions(db).admit(launch({ plan: borrowed(), run, input: "sample" }, "reader"), 0);
    const first = step(db, { kind: "reduce" });
    expect(first.remaining).toBe(2);
    expect(first.clusterActions ?? {}).toEqual({});
    respond(db, loaded);
  }
  using db = new WorkflowStore(path);
  expect(step(db, { kind: "reduce" }).clusterActions).toEqual({ first: 1 });
  respond(db, sampled);
  expect(step(db, { kind: "reduce" }).clusterActions).toEqual({ first: 1, second: 1 });
  respond(db, verified);
  const end = step(db, { kind: "reduce" });
  expect(end.disposition).toBe("success");
  expect(await replayProgram(reactions(db).history(run))).toEqual(end);
});
