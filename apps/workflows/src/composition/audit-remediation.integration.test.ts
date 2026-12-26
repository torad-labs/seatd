import { expect, test } from "bun:test";
import { connectWorkflows } from "@seatd/client/workflow-client";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { cap, scope } from "@seatd/workflow/capabilities";
import { expr } from "@seatd/workflow/expr";
import { type CheckObjective, on, program, type ReactionPlan, reduce, spec } from "@seatd/workflow/program";
import { compileProgram } from "@seatd/workflow/reactions";
import { bootPlainDaemon, plainPlace, removePlace } from "../../../feature-daemon/e2e/_plain-daemon.ts";
import { fenceDrainedInPlace } from "../adapters/sqlite/drain.sqlite.ts";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { projectContractReceipt } from "../run/cluster-order.policy.ts";
import { openClusterCapabilities } from "../run/cluster-runtime.service.ts";
import { programWakes } from "../run/program-wakes.service.ts";
import { ServicePool } from "../run/service-pool.service.ts";
import { programHost } from "./program-host.ts";

const TIMEOUT_MS = 60_000;
const SHORT_AWAKEABLE_MS = 80;
const EXPIRE_WAIT_MS = 250;
const LONG_AWAKEABLE_MS = 10_000;
const PLAN_LIMIT = 4;

function buildAwakeablePlan(startAwakeableMs = SHORT_AWAKEABLE_MS): {
  readonly plan: ReactionPlan;
  readonly objective: CheckObjective;
} {
  const scopes = [scope.keyed("rev", { keyField: "rev", policy: "replace-by-key", events: ["rev.push"] })];
  const objective: CheckObjective = {
    action: "noop",
    timeoutMs: TIMEOUT_MS,
    scopes,
    contract: spec({
      scope: "b4b5",
      limit: PLAN_LIMIT,
      proof: "job.done",
      effects: { noop: { input: {}, outcomes: { "noop.ok": {} } } },
      emits: { "rev.push": { rev: "string" } },
      awakeables: { "job.done": { result: "string" } },
    }),
  };
  const source = program({
    name: "b4b5-prog",
    scopes,
    initial: { rev: "r0", result: "" },
    reducers: [
      reduce({ id: "r-push", when: "rev.push" }, { rev: "rev" }),
      reduce({ id: "r-done", when: "job.done" }, { result: "result" }),
    ],
    rules: [
      on({ id: "start", when: "program.started" }, ({ match, awakeable, request, stop }) =>
        match([
          {
            guard: expr.eq(expr.state("rev"), expr.lit("r0")),
            intent: awakeable("job.done", { deadlineMs: startAwakeableMs, onExpire: stop("exhausted") }),
          },
          { intent: request("noop", {}) },
        ]),
      ),
      on({ id: "on-push", when: "rev.push" }, ({ awakeable, stop }) =>
        awakeable("job.done", { deadlineMs: LONG_AWAKEABLE_MS, onExpire: stop("exhausted") }),
      ),
      on({ id: "on-done", when: "job.done" }, ({ stop }) => stop("success")),
      on({ id: "on-noop", when: "noop.ok" }, ({ stop }) => stop("failure")),
    ],
  });
  return { plan: compileProgram(source, objective), objective };
}

function findPendingToken(raw: unknown): string {
  const showResult: JsonValue = JSON.parse(JSON.stringify(raw));
  let latest = "";
  if (
    isJsonObjectValue(showResult) &&
    isJsonObjectValue(showResult.cut) &&
    isJsonObjectValue(showResult.cut.awakeables)
  ) {
    for (const entry of Object.values(showResult.cut.awakeables)) {
      if (isJsonObjectValue(entry) && entry.status === "pending" && typeof entry.token === "string") {
        latest = entry.token;
      }
    }
  }
  return latest;
}

function buildUnboundServicePlan(): ReactionPlan {
  const service = cap.service("trainer", {
    mode: "shared-service",
    revision: "v1",
    capacity: 1,
    queue: 0,
    actions: ["learn"],
  });
  const objective: CheckObjective = {
    action: "trainer.learn",
    timeoutMs: TIMEOUT_MS,
    caps: [service],
    contract: spec({
      scope: "b1",
      limit: 2,
      proof: "checkpoint.published",
      effects: { "trainer.learn": { input: {}, outcomes: { "checkpoint.published": {} } } },
    }),
  };
  const source = program({
    name: "b1-check",
    caps: [service],
    initial: {},
    reducers: [],
    rules: [
      on({ id: "s0", when: "program.started" }, ({ request }) => request("trainer.learn", {})),
      on({ id: "s1", when: "checkpoint.published" }, ({ stop }) => stop("success")),
    ],
  });
  return compileProgram(source, objective);
}

test("projectContractReceipt never renames check.passed and unbound cap.service fails closed", async () => {
  const plan = buildUnboundServicePlan();
  const req = {
    run: "r1",
    operation: "op1",
    binding: {
      launch: "l1",
      realm: { run: "r1", id: "trainer", revision: 1 },
      child: "trainer",
      generation: 1,
    },
    action: "trainer.learn",
    payload: "{}",
    fingerprint: "fp1",
    inputVersion: 1,
    family: "learn",
  };
  const projected = projectContractReceipt({ run: "r1", key: "k1", plan, subject: "s", started: 1 }, req, {
    request: req,
    application: "fake",
    outcome: "check.passed",
    fields: {},
  });
  expect(projected.outcome).toBe("check.passed");

  using store = new WorkflowStore(":memory:");
  const rows = new Endpoints(store);
  const pool = new ServicePool(rows);
  await expect(
    openClusterCapabilities(
      { root: "/tmp", rows, broker: rows.broker, servicePool: pool, signal: new AbortController().signal },
      { run: "r1", key: "k1", plan, subject: "s", started: Date.now() },
    ),
  ).rejects.toThrow("requires a bound endpoint");
});

test("programHost serves awakeable and keyed over workflows.sock and fires short awakeable deadlines", async () => {
  const place = await plainPlace("private");
  const daemon = await bootPlainDaemon(place);
  try {
    using store = new WorkflowStore(`${place.root}/workflows.sqlite`);
    fenceDrainedInPlace(store);
    const { plan, objective } = buildAwakeablePlan();
    using _host = programHost(store, place.root, {
      failed(error: unknown): never {
        throw error;
      },
    });
    const wf = connectWorkflows(`${place.root}/workflows.sock`, { token: daemon.token });
    const planJson = JSON.parse(JSON.stringify(plan));
    const objJson = JSON.parse(JSON.stringify(objective));

    await wf.run({ id: "run-expire", plan: planJson, objective: objJson, subject: "s1" });
    await Bun.sleep(EXPIRE_WAIT_MS);
    expect(await wf.show({ id: "run-expire" })).toMatchObject({
      cut: { phase: "closed", disposition: "exhausted" },
    });

    const liveBuilt = buildAwakeablePlan(LONG_AWAKEABLE_MS);
    await wf.run({
      id: "run-live",
      plan: JSON.parse(JSON.stringify(liveBuilt.plan)),
      objective: JSON.parse(JSON.stringify(liveBuilt.objective)),
      subject: "s2",
    });
    await wf.keyed({
      id: "run-live",
      scope: "rev",
      key: "rev-1",
      event: "rev.push",
      payload: { rev: "rev-1" },
    });
    const pendingToken = findPendingToken(await wf.show({ id: "run-live" }));
    expect(pendingToken.length).toBeGreaterThan(0);
    await wf.awakeable({ id: "run-live", awakeableId: pendingToken, payload: { result: "ok" } });
    expect(await wf.show({ id: "run-live" })).toMatchObject({
      cut: { phase: "closed", disposition: "success", values: { result: "ok" } },
    });
  } finally {
    await daemon.close();
    await removePlace(place);
  }
});

test("programWakes schedules earliest pending awakeable deadline", async () => {
  using store = new WorkflowStore(":memory:");
  const journal = reactions(store);
  const { plan, objective } = buildAwakeablePlan();
  journal.admit(
    {
      run: "wake-1",
      binding: {
        launch: "w1",
        realm: { run: "wake-1", id: "wake", revision: 1 },
        child: "wake",
        generation: 1,
      },
      principal: "host",
      launchKey: "w1",
      plan,
      objective,
      input: "s",
      version: 1,
    },
    Date.now(),
  );
  using resources = new DisposableStack();
  const changed = programWakes(
    journal,
    (error: unknown): never => {
      throw error;
    },
    { resources },
  );
  changed("wake-1");
  await Bun.sleep(EXPIRE_WAIT_MS);
  expect(journal.read("wake-1").cut).toMatchObject({ phase: "closed", disposition: "exhausted" });
});
