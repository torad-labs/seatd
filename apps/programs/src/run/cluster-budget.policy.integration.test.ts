import { expect, test } from "bun:test";
import { cap } from "@seatd/program/capabilities";
import { on, program } from "@seatd/program/program";
import { type ClusterSpec, compileProgram, type ProgramPlan } from "@seatd/program/reactions";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { launch } from "./program.service.ts";
import type { History } from "./reactions.policy.ts";
import type { Cut, Input } from "./reactions.types.ts";

const retryOutcome = "Retry";
const measuredOutcome = "Measured";
const publishedOutcome = "Published";
const reconciled = "Reconciled";
const deniedOutcome = "Denied";
const run = "sample";
const started = 100;
const innerMs = 5000;
const outerMs = 9000;
const timeoutMs = 20_000;
const maxActions = 4;

function planFor(inner: number, outer: number): ProgramPlan {
  const tool = cap.endpoint("tool", {
    kind: "pipe-tool",
    mode: "exclusive",
    endpoint: {
      template: {
        id: "tool",
        workspace: "isolated",
        cwd: "/tmp",
        argv: ["measure"],
        adapter: "jsonl",
        io: "jsonl",
      },
      actions: ["measure"],
      catalog: { adapter: "seatd:jsonl", revision: "1" },
      cleanupMs: innerMs,
    },
  });
  const caps = [tool];
  const members = { caps: ["tool"], drainOrder: ["tool"], wires: [] };
  const clusters: ClusterSpec[] = [
    { name: "meter", ...members, budget: { maxActions: inner, timeoutMs: innerMs } },
    { name: "lab", ...members, children: ["meter"], budget: { maxActions: outer, timeoutMs: outerMs } },
  ];
  return compileProgram(
    program({
      name: "experiment",
      initial: {},
      reducers: [],
      caps,
      clusters,
      rules: [
        on({ id: "begin", when: "program.started" }, ({ request }) => request("tool.measure", {})),
        on({ id: "again", when: retryOutcome }, ({ request }) => request("tool.measure", {})),
        on({ id: "end", when: measuredOutcome }, ({ stop }) => stop("success")),
      ],
    }),
    {
      caps,
      clusters,
      timeoutMs,
      action: "tool.measure",
      contract: {
        scope: "trial",
        limit: maxActions,
        proof: "Measured",
        effects: { "tool.measure": { input: {}, outcomes: { [retryOutcome]: {}, [measuredOutcome]: {} } } },
      },
    },
  );
}

async function replayProgram(history: History): Promise<Cut> {
  using root = replayDirectory();
  const plan = `${root.path}/plan.json`;
  const trace = `${root.path}/history.json`;
  await Bun.write(plan, JSON.stringify(history.admission.plan));
  await Bun.write(trace, JSON.stringify(history));
  const entry = `${import.meta.dir}/../main.ts`;
  const result = Bun.spawnSync([process.execPath, "--no-install", entry, "client", "replay", plan, trace]);
  if (!result.success || result.stderr.length > 0) {
    throw new Error(`Replay exited ${result.exitCode}: ${result.stderr.toString()}`);
  }
  return JSON.parse(result.stdout.toString());
}

function step(store: WorkflowStore, input: Input, at = started): Cut {
  const journal = reactions(store);
  const { revision } = journal.read(run);
  const next = journal.commit(run, revision, { input, at });
  if (!next) {
    throw new Error("Lost journal ownership");
  }
  return next;
}

for (const [inner, outer] of [
  [1, 2],
  [2, 1],
] as const) {
  test(`each retry consumes every enclosing allowance (${inner}/${outer}) across reopen`, async () => {
    using root = replayDirectory();
    const file = `${root.path}/journal.sqlite`;
    const admission = launch({ plan: planFor(inner, outer), run, input: "sample" }, "reader");
    {
      using db = new WorkflowStore(file);
      reactions(db).admit(admission, started);
      expect(step(db, { kind: "reduce" })).toMatchObject({
        deadline: started + innerMs,
        clusterActions: { lab: 1, meter: 1 },
      });
      const { request } = step(db, { kind: "dispatch", binding: admission.binding });
      if (!request) {
        throw new Error("Missing outbox");
      }
      const receipt = { request, application: "one", outcome: "Retry", fields: {} };
      step(db, { kind: "receipt", receipt });
      step(db, { kind: "receipt", receipt });
    }
    using db = new WorkflowStore(file);
    const closed = step(db, { kind: "reduce" });
    expect(closed).toMatchObject({
      disposition: "exhausted",
      clusterActions: { lab: 1, meter: 1 },
      deadline: started + timeoutMs,
    });
    expect(closed.request).toBeUndefined();
    expect(await replayProgram(reactions(db).history(run))).toEqual(closed);
  });
}

test("an old committed outbox keeps its debit and start time when the journal is upgraded", async () => {
  using db = new WorkflowStore(":memory:");
  const admission = launch({ plan: planFor(1, 2), run, input: "sample" }, "reader");
  const journal = reactions(db);
  journal.admit(admission, started);
  const first = step(db, { kind: "reduce" });
  const { clusterActions: _charges, clusterStartedAt: _at, runDeadline: _root, ...original } = first;
  const oldCut = JSON.stringify({ ...original, deadline: started + timeoutMs });
  db.db.run("UPDATE reaction_runs SET snapshot=?, deadline=? WHERE run=?", [
    oldCut,
    started + timeoutMs,
    run,
  ]);
  db.db.run("UPDATE reaction_entries SET entry=json_set(entry,'$.cut',json(?)) WHERE run=?", [oldCut, run]);
  db.db.run("DROP TABLE reaction_cluster_prefix");
  const sent = step(db, { kind: "dispatch", binding: admission.binding });
  expect(sent.clusterActions).toEqual({ lab: 1, meter: 1 });
  expect(sent.deadline).toBe(started + innerMs);
  if (!sent.request) {
    throw new Error("Missing original request");
  }
  step(db, {
    kind: "receipt",
    receipt: { request: sent.request, application: "first", outcome: "Retry", fields: {} },
  });
  const end = step(db, { kind: "reduce" });
  expect(end.disposition).toBe("exhausted");
  expect(await replayProgram(journal.history(run))).toEqual(end);
});

test("nested deadlines use admission time and a late proof cannot win", async () => {
  using db = new WorkflowStore(":memory:");
  const admission = launch({ plan: planFor(2, 2), run, input: "sample" }, "reader");
  reactions(db).admit(admission, started);
  const edge = started + innerMs;
  step(db, { kind: "reduce" }, edge - 1);
  const dispatch = { kind: "dispatch", binding: admission.binding } as const;
  expect(() => step(db, dispatch, edge)).toThrow();
  const { request } = step(db, dispatch, edge - 1);
  if (!request) {
    throw new Error("Missing outbox");
  }
  const receipt = { request, application: "one", outcome: "Measured", fields: {} };
  expect(step(db, { kind: "receipt", receipt }, edge).event).toBe("check.unknown");
  expect(step(db, { kind: "reduce" }, edge).disposition).toBe("uncertain");
  const replayed = await replayProgram(reactions(db).history(run));
  expect(replayed.disposition).toBe("uncertain");
  expect(replayed.receipt).toEqual(receipt);
});

test("contracted refusal follows its declared branch without dispatch or application evidence", async () => {
  const plan = compileProgram(
    program({
      name: "publication",
      initial: {},
      reducers: [],
      rules: [
        on({ id: "begin", when: "program.started" }, ({ request }) => request("publish", {})),
        on({ id: "finished", when: publishedOutcome }, ({ stop }) => stop("failure")),
        on({ id: "refused", when: deniedOutcome }, ({ request }) => request("reconcile", {})),
        on({ id: "confirmed", when: reconciled }, ({ stop }) => stop("success")),
      ],
    }),
    {
      action: "publish",
      timeoutMs,
      routes: [{ action: "publish", forbid: true, refusal: "Denied" }],
      contract: {
        scope: "trial",
        limit: maxActions,
        proof: reconciled,
        effects: {
          reconcile: { input: {}, outcomes: { [reconciled]: {} } },
          publish: {
            input: {},
            outcomes: { [publishedOutcome]: {}, [deniedOutcome]: { reason: "string", action: "string" } },
          },
        },
      },
    },
  );
  using store = new WorkflowStore(":memory:");
  const journal = reactions(store);
  journal.admit(launch({ plan, run, input: "sample" }, "reader"), started);
  const refused = step(store, { kind: "reduce" });
  expect(refused).toMatchObject({
    phase: "answered",
    remaining: maxActions - 1,
    event: "Denied",
    eventPayload: { action: "publish", reason: "forbidden" },
  });
  expect(refused.request).toBeUndefined();
  expect(refused.receipt).toBeUndefined();
  expect(step(store, { kind: "reduce" }).request?.action).toBe("reconcile");
  const { request } = step(store, { kind: "dispatch", binding: journal.admission(run).binding });
  if (!request) {
    throw new Error("Missing independent reconciliation request");
  }
  step(store, {
    kind: "receipt",
    receipt: { request, application: "verified", outcome: reconciled, fields: {} },
  });
  expect(step(store, { kind: "reduce" }).disposition).toBe("success");
  expect(await replayProgram(journal.history(run))).toMatchObject({
    disposition: "success",
    forbidden: "publish",
  });
});

test("shared siblings debit only the issuing rule; the reserved duty survives both exhausted allowances", async () => {
  const caps = [
    cap.service("meter", {
      mode: "shared-service",
      actions: ["sample", "release"],
      capacity: 1,
      queue: 1,
      revision: "r1",
    }),
  ];
  const members = { caps: ["meter"], wires: [], drainOrder: ["meter"] };
  const clusters: ClusterSpec[] = [
    { ...members, name: "left", ruleIds: ["begin"], budget: { maxActions: 1, timeoutMs: innerMs } },
    { ...members, name: "right", ruleIds: ["again"], budget: { maxActions: 1, timeoutMs: outerMs } },
  ];
  const plan = compileProgram(
    program({
      name: "siblings",
      initial: {},
      reducers: [],
      clusters,
      caps,
      rules: [
        on({ id: "begin", when: "program.started" }, ({ request }) => request("meter.sample", {})),
        on({ id: "again", when: retryOutcome }, ({ request }) => request("meter.sample", {})),
        on({ id: "done", when: measuredOutcome }, ({ stop }) => stop("success")),
      ],
    }),
    {
      action: "meter.sample",
      caps,
      clusters,
      timeoutMs,
      duties: [{ id: "cleanup", action: "meter.release", after: [] }],
      contract: {
        scope: "trial",
        limit: 2,
        proof: measuredOutcome,
        effects: { "meter.sample": { input: {}, outcomes: { [retryOutcome]: {}, [measuredOutcome]: {} } } },
      },
    },
  );
  const admission = launch({ plan, input: "sample", run }, "reader");
  using dir = replayDirectory();
  const path = `${dir.path}/siblings.sqlite`;
  const dispatch = { kind: "dispatch", binding: admission.binding } as const;
  {
    using db = new WorkflowStore(path);
    reactions(db).admit(admission, started);
    expect(step(db, { kind: "reduce" }).clusterActions).toEqual({ left: 1 });
    const { request } = step(db, dispatch);
    if (!request) {
      throw new Error("Missing first sample");
    }
    step(db, {
      kind: "receipt",
      receipt: { request, application: "left", outcome: retryOutcome, fields: {} },
    });
  }
  using db = new WorkflowStore(path);
  const rightAt = started + innerMs;
  const right = step(db, { kind: "reduce" }, rightAt);
  expect(right.deadline).toBe(started + outerMs);
  expect(right.clusterActions).toEqual({ left: 1, right: 1 });
  const sample = step(db, dispatch, rightAt).request;
  if (!sample) {
    throw new Error("Missing second sample");
  }
  step(
    db,
    {
      kind: "receipt",
      receipt: { request: sample, application: "right", outcome: measuredOutcome, fields: {} },
    },
    rightAt,
  );
  const dutyAt = started + outerMs;
  const duty = step(db, { kind: "reduce" }, dutyAt);
  expect(duty.request?.action).toBe("meter.release");
  expect(duty.deadline).toBe(started + timeoutMs);
  expect(duty.clusterActions).toEqual(right.clusterActions);
  const release = step(db, dispatch, dutyAt).request;
  if (!release) {
    throw new Error("Missing reserved release");
  }
  step(
    db,
    { kind: "receipt", receipt: { request: release, application: "release", outcome: "check.passed" } },
    dutyAt,
  );
  expect(step(db, { kind: "reduce" }, dutyAt).disposition).toBe("success");
  expect(await replayProgram(reactions(db).history(run))).toMatchObject({
    disposition: "success",
    clusterActions: { left: 1, right: 1 },
  });
});
