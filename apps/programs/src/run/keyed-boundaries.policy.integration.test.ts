import { expect, test } from "bun:test";
import { cap } from "@seatd/program/capabilities";
import { on, program } from "@seatd/program/program";
import {
  type ClusterSpec,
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
import type { Cut, Input } from "./reactions.types.ts";

const timeoutMs = 10_000;
const windowMs = 100;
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

function monitored(): ProgramPlan {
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
        on({ id: "wait", when: ready }, ({ awakeable, stop }) =>
          awakeable(saved, { deadlineMs: windowMs, onExpire: stop("failure") }),
        ),
        on({ id: "finish", when: saved }, ({ stop }) => stop("success")),
      ],
    }),
    {
      action: "prepare",
      timeoutMs,
      specs,
      contract: {
        scope: "document",
        limit: 1,
        proof: saved,
        awakeables: { [saved]: {} },
        effects: { prepare: { input: {}, outcomes: { [ready]: {} } } },
      },
    },
  );
}

for (const expires of [false, true]) {
  test(`a hot wait closes on ${expires ? "bounded failure" : "the declared success witness"} after reopen`, async () => {
    using root = replayDirectory();
    const path = `${root.path}/monitor.sqlite`;
    {
      using db = new WorkflowStore(path);
      const plan = monitored();
      reactions(db).admit(launch({ plan, run, input: "document" }, "writer"), 0);
      step(db, { kind: "reduce" });
      respond(db, ready);
      expect(step(db, { kind: "reduce" }).monitors?.commit?.state).toBe("pending");
    }
    using db = new WorkflowStore(path);
    const journal = reactions(db);
    const [wake] = Object.values(journal.read(run).cut.awakeables ?? {});
    if (!wake) {
      throw new Error("No pending callback");
    }
    const answer = { kind: "awake", token: wake.token, payload: {} } as const;
    if (expires) {
      const failed = step(db, { kind: "expire" }, wake.deadline);
      expect(failed).toMatchObject({ disposition: "failure", monitors: { commit: { state: "pending" } } });
      expect(failed.proofs).toBeUndefined();
      expect(() => step(db, answer, wake.deadline + 1)).toThrow();
      expect(journal.read(run).cut).toEqual(failed);
    } else {
      expect(step(db, answer, wake.deadline - 1)).toMatchObject({
        disposition: "success",
        monitors: { commit: { state: "confirmed" } },
      });
    }
    expect(await replayProgram(journal.history(run))).toEqual(journal.read(run).cut);
  });
}

function alternatives(hard: boolean) {
  const requires = ["lint", "review"].map((id, index) => {
    const other = index === 0 ? "review" : "lint";
    return { id, producer: id, generation: 1, after: hard ? [other] : [], anyOf: [other] };
  });
  const goal = { ...objective, requires };
  return { ...admission, objective: goal, plan: compileReactions("approval", rules, { objective: goal }) };
}

test("mutual alternatives do not erase hard prerequisite cycles", () => {
  expect(() => alternatives(true)).toThrow("WAIT_CYCLE");
});

for (const id of ["lint", "review"]) {
  test(`mutual alternatives accept an independent ${id} producer without a phantom sibling`, async () => {
    using db = new WorkflowStore(":memory:");
    const journal = reactions(db);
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
        on({ id: "sample", when: "Loaded" }, ({ request }) => request("shared.sample", {})),
        on({ id: "verify", when: "Sampled" }, ({ request }) => request("shared.verify", {})),
        on({ id: "done", when: "Verified" }, ({ stop }) => stop("success")),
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
        proof: "Verified",
        effects: {
          "shared.load": { input: {}, outcomes: { Loaded: {} } },
          "shared.sample": { input: {}, outcomes: { Sampled: {} } },
          "shared.verify": { input: {}, outcomes: { Verified: {} } },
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
    respond(db, "Loaded");
  }
  using db = new WorkflowStore(path);
  expect(step(db, { kind: "reduce" }).clusterActions).toEqual({ first: 1 });
  respond(db, "Sampled");
  expect(step(db, { kind: "reduce" }).clusterActions).toEqual({ first: 1, second: 1 });
  respond(db, "Verified");
  const end = step(db, { kind: "reduce" });
  expect(end.disposition).toBe("success");
  expect(await replayProgram(reactions(db).history(run))).toEqual(end);
});
