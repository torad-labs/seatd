import { type Controller, cap, on, program, reduce, scope, spec } from "@seatd/program";
import { SUBPROGRAM_OPERATIONS } from "@seatd/program/capabilities";
import { expr } from "@seatd/program/expr";
import { compileProgram, type ProgramPlan } from "@seatd/program/reactions";
import type { PlainDaemon } from "../../daemon/e2e/_plain-daemon.ts";
import { SpawnedLoopStore } from "../src/adapters/sqlite/spawned-loops.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { type Snapshot, snapshot, waitUntil } from "./_program-session.ts";

const CLEANUP_MS = 5000;
const CHILD_TIMEOUT_MS = 60_000;
const PARENT_TIMEOUT_MS = 7_200_000;
const ONE_HOUR_MS = 3_600_000;
const RESERVE_MS = 10_000;
const PARENT_LIMIT = 12;
const EXTENSION_BUDGET = 3;
const GATE_POLL_MS = 20;

const OVER_FIELDS = {
  childRunId: "string",
  disposition: "string",
  batchStatus: "string",
  success: "number",
  loss: "number",
  valuesJson: "string",
  wakeKey: "string",
} as const;

const QUICK_TOOL_SOURCE = [
  "for await (const line of console) {",
  "  const { id } = JSON.parse(line);",
  '  await Bun.stdout.write(JSON.stringify({ id, outcome: "worked", fields: {} }) + "\\n");',
  "}",
].join("\n");

function childToolSource(home: string, gateMode: "second" | "first"): string {
  return [
    `const home = ${JSON.stringify(home)};`,
    `const gateMode = ${JSON.stringify(gateMode)};`,
    'const firstFile = home + "/c1-ran";',
    'const releaseFile = home + "/release-child";',
    "for await (const line of console) {",
    "  const { id } = JSON.parse(line);",
    "  const seen = await Bun.file(firstFile).exists();",
    '  const wait = gateMode === "first" || seen;',
    "  if (!seen) {",
    '    await Bun.write(firstFile, "1");',
    "  }",
    "  if (wait) {",
    `    while (!(await Bun.file(releaseFile).exists())) { await Bun.sleep(${GATE_POLL_MS}); }`,
    "  }",
    '  await Bun.stdout.write(JSON.stringify({ id, outcome: "slept", fields: {} }) + "\\n");',
    "}",
  ].join("\n");
}

function buildChildPlan(home: string, scriptPath: string): ProgramPlan {
  const tool = cap.program("tool", {
    cwd: home,
    io: "jsonl",
    cleanupMs: CLEANUP_MS,
    cmd: [process.execPath, scriptPath],
    actions: { sleep: { input: {}, outcomes: { slept: {} } } },
  });
  return compileProgram(
    program({
      name: "delay-wake-child",
      caps: [tool],
      initial: {},
      reducers: [],
      rules: [
        on({ id: "start-sleep", when: "program.started" }, ({ request }) => request("tool.sleep", {})),
        on({ id: "finish-sleep", when: "slept" }, ({ stop }) => stop("success")),
      ],
    }),
    {
      action: "tool.sleep",
      timeoutMs: CHILD_TIMEOUT_MS,
      caps: [tool.declaration],
      contract: spec({
        scope: "delay-wake-child",
        limit: 1,
        proof: "slept",
        effects: { "tool.sleep": { cap: "tool", input: {}, outcomes: { slept: {} } } },
      }),
    },
  );
}

type LiteralMap = Readonly<Record<string, ReturnType<typeof expr.lit>>>;

function spawnPayload(childId: string, childJson: string): LiteralMap {
  return {
    childRunId: expr.lit(childId),
    subject: expr.lit(childId),
    proposal: expr.lit(childJson),
    batch: expr.lit(""),
    wakeScope: expr.lit("s"),
    wakeKey: expr.lit(childId),
    wakeEvent: expr.lit("over"),
  };
}

function buildParentRules(childJson: string): Controller[] {
  return [
    on({ id: "start", when: "program.started" }, ({ request }) => request("own.work", {})),
    on({ id: "after-work", when: "worked", reads: ["lastChild"] }, ({ match, request }) =>
      match([
        {
          guard: expr.eq(expr.state("lastChild"), expr.lit("")),
          intent: request("loops.spawnLoop", {}, { payload: spawnPayload("c1", childJson) }),
        },
        { intent: request("loops.spawnLoop", {}, { payload: spawnPayload("c2", childJson) }) },
      ]),
    ),
    on({ id: "wait-wake", when: "loopSpawned" }, ({ delay, emit }) => delay(ONE_HOUR_MS, emit("look"))),
    on({ id: "spawn-failed", when: "loopSpawnFailed" }, ({ stop }) => stop("failure")),
    on({ id: "timer-fired", when: "look" }, ({ stop }) => stop("failure")),
    on({ id: "handle-over", when: "over", reads: ["lastChild"] }, ({ match, request, stop }) =>
      match([
        { guard: expr.eq(expr.state("lastChild"), expr.lit("c1")), intent: request("own.work", {}) },
        { intent: stop("success") },
      ]),
    ),
  ];
}

async function buildParentFixture(
  home: string,
  options: { readonly mode?: "service"; readonly gateMode: "second" | "first" },
): Promise<ProgramPlan> {
  const quickPath = `${home}/quick.ts`;
  const childPath = `${home}/child-tool.ts`;
  await Bun.write(quickPath, QUICK_TOOL_SOURCE);
  await Bun.write(childPath, childToolSource(home, options.gateMode));
  const own = cap.program("own", {
    cwd: home,
    io: "jsonl",
    cleanupMs: CLEANUP_MS,
    cmd: [process.execPath, quickPath],
    actions: { work: { input: {}, outcomes: { worked: {} } } },
  });
  const loops = cap.subprogram("loops", { cwd: home, actions: ["spawnLoop"] });
  const childPlan = buildChildPlan(home, childPath);
  const wakeScope = scope.keyed("s", { keyField: "wakeKey", policy: "reject-duplicate", events: ["over"] });
  return compileProgram(
    program({
      name: "delay-wake-parent",
      ...(options.mode !== undefined && { mode: options.mode }),
      caps: [own, loops],
      scopes: [wakeScope],
      initial: { lastChild: "" },
      reducers: [reduce({ id: "note-over", when: "over" }, { lastChild: "childRunId" })],
      rules: buildParentRules(JSON.stringify(childPlan)),
    }),
    {
      action: "own.work",
      ...(options.mode !== undefined && { mode: options.mode }),
      timeoutMs: PARENT_TIMEOUT_MS,
      caps: [own.declaration, loops.declaration],
      scopes: [wakeScope],
      extension: {
        maxProposals: EXTENSION_BUDGET,
        maxChildren: EXTENSION_BUDGET,
        maxActions: EXTENSION_BUDGET,
        maxDepth: 1,
        ports: [{ id: "loops", actions: ["tool.sleep"], reserveMs: RESERVE_MS, child: childPlan.objective }],
      },
      contract: spec({
        scope: "delay-wake-parent",
        limit: PARENT_LIMIT,
        proof: "over",
        emits: { look: {}, over: OVER_FIELDS },
        effects: {
          "own.work": { cap: "own", input: {}, outcomes: { worked: {} } },
          "loops.spawnLoop": { cap: "loops", ...SUBPROGRAM_OPERATIONS.spawnLoop },
        },
      }),
    },
  );
}

async function maybeSnapshot(daemon: PlainDaemon, id: string): Promise<Snapshot | undefined> {
  try {
    return await snapshot(daemon, id);
  } catch (error) {
    const message = String(error);
    if (message.includes("Unknown endpoint") || message.includes("No run")) {
      return undefined;
    }
    throw error;
  }
}

function readLoopStatus(
  root: string,
  child: string,
): { readonly state: string; readonly isWakePending: boolean } | undefined {
  using store = new WorkflowStore(`${root}/workflows.sqlite`);
  const record = new SpawnedLoopStore(store).read(child);
  if (record === undefined) {
    return undefined;
  }
  return { state: record.state, isWakePending: record.isWakePending };
}

async function waitWaitingWithSentChild(
  daemon: PlainDaemon,
  options: { readonly parentId: string; readonly childId: string; readonly expectedLastChild?: string },
): Promise<void> {
  await waitUntil(`${options.childId} sent while ${options.parentId} waits on 1h delay`, async () => {
    const parentSnap = await maybeSnapshot(daemon, options.parentId);
    const childSnap = await maybeSnapshot(daemon, options.childId);
    if (parentSnap?.endpoint.live === undefined || childSnap?.endpoint.live === undefined) {
      return;
    }
    const isLastChildOk =
      options.expectedLastChild === undefined ||
      parentSnap.cut.values?.lastChild === options.expectedLastChild;
    if (
      parentSnap.cut.phase === "waiting" &&
      parentSnap.cut.timer?.status === "pending" &&
      isLastChildOk &&
      childSnap.cut.phase === "sent"
    ) {
      return true;
    }
  });
}

export { buildParentFixture, readLoopStatus, waitWaitingWithSentChild };
