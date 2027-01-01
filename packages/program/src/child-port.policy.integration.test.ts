import { expect, test } from "bun:test";
import { withTree } from "./_compiler-tree.ts";
import { childPort, DEFAULT_CHILD_PORT_RESERVE_MS, extensionBudget } from "./child-port.policy.ts";
import { buildProgram } from "./compiler.adapter.ts";
import { cap, on, program, spec } from "./program.types.ts";
import { compileProgram, type ProgramPlan, verifyBatch, verifyProgramPlan } from "./reactions.policy.ts";

const CHILD_LIMIT = 4;
const CHILD_TIMEOUT_MS = 10_000;
const PARENT_TIMEOUT_MS = 60_000;
const GRANDPARENT_TIMEOUT_MS = 120_000;
const RESERVE_MS = 1000;
const CLEANUP_MS = 100;
const WAVE_COUNT = 4;
const BATCH_SLOTS = 3;
const GRANDPARENT_COUNT = 2;
const EXPECTED_TWO_CHILD_ACTIONS = 8;
const EXPECTED_NESTED_PROPOSALS = 6;
const EXPECTED_NESTED_CHILDREN = 6;
const EXPECTED_NESTED_ACTIONS = 20;
const EXPECTED_BATCH_ACTIONS = 16;

function buildTsPlan(code: string): Promise<ProgramPlan> {
  return withTree({ "program.ts": code }, (dir) => buildProgram(`${dir}/program.ts`));
}

const workerCap = cap.program("worker", {
  cmd: ["bun", "worker.ts"],
  cwd: "/tmp",
  io: "jsonl",
  cleanupMs: CLEANUP_MS,
  actions: {
    step: {
      input: { seed: "string" },
      outcomes: { stepped: { score: "number" }, failed: { reason: "string" } },
    },
  },
});

function leafChildSource(): ReturnType<typeof program> {
  return program({
    name: "leaf-worker",
    caps: [workerCap],
    limit: CHILD_LIMIT,
    timeoutMs: CHILD_TIMEOUT_MS,
    initial: { seed: "s0" },
    rules: [
      on({ id: "start", when: "program.started" }, ({ request }) => request("worker.step", { seed: "seed" })),
      on({ id: "done", when: "stepped" }, ({ stop }) => stop("success")),
      on({ id: "fail", when: "failed" }, ({ stop }) => stop("failure")),
    ],
  });
}

const ZERO_CAP_TS = `
  import { attach, cap, childPort, extensionBudget, instantiate, on, port, program, stop } from "@seatd/program";
  const tool = cap.program("worker", {
    cmd: ["bun", "worker.ts"],
    cwd: "/tmp",
    io: "jsonl",
    actions: { step: { input: {}, outcomes: { done: {} } } },
  });
  const child = program({
    name: "leaf-child",
    caps: [tool],
    limit: 4,
    timeoutMs: 10_000,
    initial: { gen: 1 },
    rules: [
      on({ when: "program.started", requests: [tool.actions.step] }, () => tool.actions.step({})),
      on({ when: tool.ports.done, stops: ["success"] }, () => stop("success")),
    ],
  });
  const Keeper = port("keeper", { proposal: "string" });
  const keeperPort = childPort("keeper", child, { reserveMs: 2000 });
  export default program({
    name: "zero-cap-service",
    mode: "service",
    limit: 2,
    timeoutMs: 60_000,
    extension: extensionBudget([{ port: keeperPort, count: 2 }]),
    effects: {
      keeper: {
        input: { proposal: "string" },
        outcomes: { keeperDone: { child: "string" }, keeperRefused: { reason: "string" } },
      },
    },
    initial: { gen: 1 },
    rules: [
      on({ when: "program.started", reads: ["gen"], attaches: [Keeper] }, (_, ctx) =>
        attach(Keeper, { proposal: instantiate(child, { gen: ctx.state.gen }) }),
      ),
      on({ when: "keeperDone", stops: ["success"] }, () => stop("success")),
      on({ when: "keeperRefused", stops: ["failure"] }, () => stop("failure")),
    ],
  });
`;

const PROVIDER_LOSS_TS = `
  import { cap, on, program, stop } from "@seatd/program";
  const svc = cap.service("governor", {
    access: "shared",
    lease: "request",
    revision: "1",
    cmd: ["bun", "gov.ts"],
    cwd: "/tmp",
    io: "jsonl",
    capacity: 2,
    queue: 4,
    actions: {
      ask: {
        input: {},
        outcomes: { granted: {}, providerLost: { providerLost: "boolean", reason: "string" } },
        onProviderLost: "providerLost",
        retry: { maxAttempts: 2, backoffMs: 100, retryOutcomes: ["providerLost"] },
      },
    },
  });
  export default program({
    name: "svc-loss-valid",
    caps: [svc],
    limit: 2,
    timeoutMs: 10_000,
    initial: {},
    rules: [
      on({ when: "program.started", requests: [svc.actions.ask] }, () => svc.actions.ask({})),
      on({ when: svc.ports.granted, stops: ["success"] }, () => stop("success")),
      on({ when: svc.ports.providerLost, stops: ["failure"] }, () => stop("failure")),
    ],
  });
`;

test("childPort and extensionBudget compile cleanly for a zero-cap service orchestrator", async () => {
  const plan = await buildTsPlan(ZERO_CAP_TS);
  expect(plan.caps).toBeUndefined();
  expect(plan.objective.mode).toBe("service");
  expect(plan.objective.extension?.maxProposals).toBe(2);
  expect(plan.objective.extension?.maxChildren).toBe(2);
  expect(plan.objective.extension?.maxActions).toBe(EXPECTED_TWO_CHILD_ACTIONS);
  expect(plan.objective.extension?.ports[0]?.actions).toEqual(["worker.step"]);
  expect(JSON.stringify(plan.objective.extension)).not.toContain("__source_");
});

test("childPort overrides and extensionBudget compute nested and batched escrow", async () => {
  await withTree({ "marker.txt": "ok" }, async () => Promise.resolve());
  const leaf = leafChildSource();
  const leafPort = childPort("leaf", leaf);
  expect(leafPort.reserveMs).toBe(DEFAULT_CHILD_PORT_RESERVE_MS);
  const midPort = childPort("mid", leaf, {
    reserveMs: RESERVE_MS,
    deniedPaths: ["/sealed/exam"],
    isOpenTopology: true,
  });
  expect(midPort.deniedPaths).toEqual(["/sealed/exam"]);
  expect(midPort.isOpenTopology).toBe(true);
  const midPlan = compileProgram(
    program({
      name: "mid-zero-cap",
      limit: 2,
      timeoutMs: PARENT_TIMEOUT_MS,
      extension: extensionBudget([{ port: leafPort, count: 2 }]),
      effects: {
        leaf: {
          input: { proposal: "string" },
          outcomes: { leafDone: { child: "string" }, leafRefused: { reason: "string" } },
        },
      },
      initial: { proposal: "" },
      rules: [
        on({ id: "go", when: "program.started", attaches: ["leaf"] }, ({ attach }) =>
          attach("leaf", { proposal: "proposal" }),
        ),
        on({ id: "end", when: "leafDone" }, ({ stop }) => stop("success")),
        on({ id: "fail", when: "leafRefused" }, ({ stop }) => stop("failure")),
      ],
    }),
  );
  const nested = extensionBudget([{ port: childPort("mid", midPlan), count: GRANDPARENT_COUNT }]);
  expect(nested).toMatchObject({
    maxProposals: EXPECTED_NESTED_PROPOSALS,
    maxChildren: EXPECTED_NESTED_CHILDREN,
    maxActions: EXPECTED_NESTED_ACTIONS,
    maxDepth: 2,
  });
  const batched = extensionBudget([{ port: leafPort, count: WAVE_COUNT, maxBatchSlots: BATCH_SLOTS }]);
  expect(batched.maxActions).toBe(WAVE_COUNT * BATCH_SLOTS * CHILD_LIMIT);
  const verifiedBatch = verifyBatch(verifyProgramPlan(midPlan, midPlan.objective), {
    version: 1,
    capacity: 1,
    maxActions: EXPECTED_BATCH_ACTIONS,
    slots: [{ id: "s1", subject: "x" }],
  });
  expect(verifiedBatch.slots).toHaveLength(1);
});

test("empty child and non-extension zero-cap parent are rejected", async () => {
  await withTree({ "marker.txt": "ok" }, async () => Promise.resolve());
  const emptyChild = program({
    name: "empty-child",
    limit: 1,
    timeoutMs: CHILD_TIMEOUT_MS,
    initial: {},
    rules: [on({ id: "start", when: "program.started" }, ({ stop }) => stop("failure"))],
  });
  expect(() => childPort("bad", emptyChild)).toThrow("proof");
  const unmanagedPlan = compileProgram(
    program({
      name: "bad-parent",
      limit: 1,
      timeoutMs: GRANDPARENT_TIMEOUT_MS,
      initial: {},
      rules: [
        on({ id: "start", when: "program.started" }, ({ request }) => request("noop", {})),
        on({ id: "finish", when: "done" }, ({ stop }) => stop("success")),
      ],
    }),
    {
      action: "noop",
      timeoutMs: GRANDPARENT_TIMEOUT_MS,
      contract: spec({
        scope: "bad",
        limit: 1,
        proof: "done",
        effects: { noop: { input: {}, outcomes: { done: {} } } },
      }),
    },
  );
  expect(() =>
    verifyBatch(unmanagedPlan, {
      version: 1,
      capacity: 1,
      maxActions: 1,
      slots: [{ id: "s1", subject: "x" }],
    }),
  ).toThrow("managed endpoint");
});

test("onProviderLost compiles on cap.service and rejects non-service capabilities", async () => {
  const validPlan = await buildTsPlan(PROVIDER_LOSS_TS);
  expect(validPlan.objective.contract?.effects["governor.ask"]?.onProviderLost).toBe("providerLost");

  const toolCap = cap.program("tool", {
    cmd: ["bun", "tool.ts"],
    cwd: "/tmp",
    io: "jsonl",
    actions: { ask: { input: {}, outcomes: { ok: {}, lost: { reason: "string" } }, onProviderLost: "lost" } },
  });
  expect(() =>
    compileProgram(
      program({
        name: "bad-non-service",
        caps: [toolCap],
        limit: 1,
        timeoutMs: CHILD_TIMEOUT_MS,
        initial: {},
        rules: [
          on({ id: "go", when: "program.started" }, ({ request }) => request("tool.ask", {})),
          on({ id: "ok", when: "ok" }, ({ stop }) => stop("success")),
          on({ id: "lost", when: "lost" }, ({ stop }) => stop("failure")),
        ],
      }),
    ),
  ).toThrow("only supported on cap.service");
});

test("onProviderLost rejects incompatible outcome shapes", async () => {
  await withTree({ "marker.txt": "ok" }, async () => Promise.resolve());
  const badShapeSvc = cap.service("svc", {
    access: "shared",
    revision: "1",
    cmd: ["bun", "svc.ts"],
    cwd: "/tmp",
    io: "jsonl",
    capacity: 1,
    queue: 2,
    actions: {
      ask: { input: {}, outcomes: { ok: {}, lost: { customRequired: "number" } }, onProviderLost: "lost" },
    },
  });
  expect(() =>
    compileProgram(
      program({
        name: "bad-shape",
        caps: [badShapeSvc],
        limit: 1,
        timeoutMs: CHILD_TIMEOUT_MS,
        initial: {},
        rules: [
          on({ id: "go", when: "program.started" }, ({ request }) => request("svc.ask", {})),
          on({ id: "ok", when: "ok" }, ({ stop }) => stop("success")),
          on({ id: "lost", when: "lost" }, ({ stop }) => stop("failure")),
        ],
      }),
    ),
  ).toThrow("must accept empty or { providerLost?, reason? }");
});
