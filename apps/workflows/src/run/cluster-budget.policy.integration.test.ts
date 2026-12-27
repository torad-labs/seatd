import { expect, test } from "bun:test";
import { cap } from "@seatd/program/capabilities";
import { on, program } from "@seatd/program/program";
import { type ClusterSpec, compileProgram, type ReactionPlan } from "@seatd/program/reactions";
import { replayDirectory } from "../adapters/host-files/workflow-files.adapter.ts";
import { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { launch } from "./program.service.ts";
import type { History } from "./reactions.policy.ts";
import type { Cut, Input } from "./reactions.types.ts";

const retryOutcome = "Retry";
const measuredOutcome = "Measured";
const publishedOutcome = "Published";
const deniedOutcome = "Denied";
const run = "sample";
const started = 100;
const innerMs = 5000;
const outerMs = 9000;
const timeoutMs = 20_000;
const maxActions = 4;

function planFor(inner: number, outer: number): ReactionPlan {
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
        on({ id: "finished", when: publishedOutcome }, ({ stop }) => stop("success")),
        on({ id: "refused", when: deniedOutcome }, ({ stop }) => stop("failure")),
      ],
    }),
    {
      action: "publish",
      timeoutMs,
      routes: [{ action: "publish", forbid: true, refusal: "Denied" }],
      contract: {
        scope: "trial",
        limit: maxActions,
        proof: "Published",
        effects: {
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
  expect(step(store, { kind: "reduce" }).disposition).toBe("failure");
  expect(await replayProgram(journal.history(run))).toMatchObject({
    disposition: "failure",
    forbidden: "publish",
  });
});
