import { expr } from "@seatd/program/expr";
import { cap, childPort, extensionBudget, on, program, reduce } from "@seatd/program/program";
import { compileProgram, type ProgramPlan } from "@seatd/program/reactions";
import { verifiedPlan } from "../adapters/sqlite/_verified-plan.ts";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { Links } from "../adapters/sqlite/links.sqlite.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import type { SpawnedLoopStore } from "../adapters/sqlite/spawned-loops.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { openClusterCapabilities } from "../run/cluster-runtime.service.ts";
import type { CapabilityLive } from "../run/lifetime.types.ts";
import { ServicePool } from "../run/service-pool.service.ts";
import { executeChildRun } from "./_attachment-escrow-refund.ts";
import { claimChild } from "./attachment-continuation.ts";
import { admit, hasManagedCapabilities } from "./run-admission.ts";
import { isMultiCap } from "./run-settlement.ts";

const CHILD_LIMIT = 4;
const CHILD_TIMEOUT_MS = 10_000;
const SUPERVISOR_TIMEOUT_MS = 60_000;
const RESERVE_MS = 1000;
const EPOCH_LIMIT = 2;
const THIRD_EPOCH = 3;
const FIVE_WAVES = 5;

const probeCap = cap.program("tool", {
  cmd: ["bun", "probe.ts"],
  cwd: "/tmp",
  io: "jsonl",
  cleanupMs: 100,
  actions: { probe: { input: {}, outcomes: { probed: { done: "boolean" } } } },
});

function buildLeafChildPlan(): ProgramPlan {
  return verifiedPlan(
    compileProgram(
      program({
        name: "zero-cap-child",
        caps: [probeCap],
        limit: CHILD_LIMIT,
        timeoutMs: CHILD_TIMEOUT_MS,
        initial: { isDone: false },
        reducers: [reduce({ id: "recordDone", when: "probed" }, { isDone: "done" })],
        rules: [
          on({ id: "startProbe", when: "program.started" }, ({ request }) => request("tool.probe", {})),
          on({ id: "finishProbe", when: "probed" }, ({ match, request, stop }) =>
            match([
              { guard: expr.eq(expr.event("done"), expr.lit(true)), intent: stop("success") },
              { intent: request("tool.probe", {}) },
            ]),
          ),
        ],
      }),
    ),
  );
}

interface SupervisorConfig {
  readonly mode: "service" | "autonomous";
  readonly targetWaves: number;
  readonly perEpochCount: number;
  readonly extensionCount?: number;
}

function buildZeroCapSupervisorPlan(childPlan: ProgramPlan, options: SupervisorConfig): ProgramPlan {
  const workerPort = childPort("keeper", childPlan, { reserveMs: RESERVE_MS });
  const doneGuard = expr.gte(expr.state("wavesCompleted"), expr.lit(options.targetWaves));
  return verifiedPlan(
    compileProgram(
      program({
        name: `zero-cap-${options.mode}-supervisor`,
        mode: options.mode,
        limit: options.perEpochCount,
        timeoutMs: SUPERVISOR_TIMEOUT_MS,
        extension: extensionBudget([
          { port: workerPort, count: options.extensionCount ?? options.perEpochCount },
        ]),
        effects: {
          keeper: {
            input: { proposal: "string" },
            outcomes: { keeperReturned: { child: "string" }, keeperBroke: { reason: "string" } },
          },
        },
        initial: { wavesCompleted: 0, proposalJson: JSON.stringify(childPlan) },
        reducers: [
          reduce(
            { id: "countReturned", when: "keeperReturned" },
            {},
            { compute: { wavesCompleted: expr.add(expr.state("wavesCompleted"), expr.lit(1)) } },
          ),
          reduce(
            { id: "countBroke", when: "keeperBroke" },
            {},
            { compute: { wavesCompleted: expr.add(expr.state("wavesCompleted"), expr.lit(1)) } },
          ),
        ],
        rules: [
          on({ id: "startKeeper", when: "program.started", attaches: ["keeper"] }, ({ attach }) =>
            attach("keeper", { proposal: "proposalJson" }),
          ),
          on({ id: "afterReturn", when: "keeperReturned", attaches: ["keeper"] }, ({ match, attach, stop }) =>
            match([
              { guard: doneGuard, intent: stop("success") },
              { intent: attach("keeper", { proposal: "proposalJson" }) },
            ]),
          ),
          on({ id: "afterCrash", when: "keeperBroke", attaches: ["keeper"] }, ({ match, attach, stop }) =>
            match([
              { guard: doneGuard, intent: stop("success") },
              { intent: attach("keeper", { proposal: "proposalJson" }) },
            ]),
          ),
        ],
      }),
    ),
  );
}

interface ZeroCapRunContext {
  readonly rows: Endpoints;
  readonly journal: ReactionStore;
  readonly links: Links;
  readonly at: number;
  readonly isManaged: boolean;
  readonly isMulti: boolean;
  readonly capLives: Readonly<Record<string, CapabilityLive>>;
}

async function openZeroCapRun(
  store: WorkflowStore,
  plan: ProgramPlan,
  runId: string,
): Promise<ZeroCapRunContext> {
  const rows = new Endpoints(store);
  const journal = new ReactionStore(store);
  const links = new Links(store);
  const isManaged = hasManagedCapabilities(plan);
  const cmd = { id: runId, action: "run" as const, plan, subject: runId };
  const admitted = admit({ rows, store, journal }, cmd, undefined);
  const isMulti = isMultiCap(admitted);
  const abort = new AbortController();
  const bound = await openClusterCapabilities(
    { root: "/tmp", rows, broker: rows.broker, servicePool: new ServicePool(rows), signal: abort.signal },
    admitted,
  );
  rows.bindCluster(admitted, bound, journal);
  return { rows, journal, links, at: Date.now(), isManaged, isMulti, capLives: bound.capLives };
}

interface WaveHarness {
  readonly store: WorkflowStore;
  readonly rows: Endpoints;
  readonly journal: ReactionStore;
  readonly links: Links;
}

function runSupervisorWave(
  harness: WaveHarness,
  runId: string,
  options: { readonly at: number; readonly actionsToConsume: number; readonly isCleanSettlement: boolean },
): void {
  const { revision } = harness.journal.read(runId);
  harness.journal.commit(runId, revision, { at: options.at, input: { kind: "reduce" } });
  const req = harness.journal.read(runId).cut.request;
  if (!req?.attachment) {
    throw new Error(`Expected attachment request on ${runId}`);
  }
  const link = claimChild(harness, req);
  if (link === undefined) {
    throw new Error(`Expected child link on ${runId}`);
  }
  executeChildRun(harness, link, {
    actionsToConsume: options.actionsToConsume,
    isCleanSettlement: options.isCleanSettlement,
  });
}

function registerEpochOneLoop(
  loops: SpawnedLoopStore,
  options: {
    readonly parent: string;
    readonly child: string;
    readonly plan: ProgramPlan;
    readonly at: number;
  },
): void {
  loops.recordAttempt(options.parent, `op:${options.child}`, { isAccepted: true, serviceEpoch: 1 });
  loops.register(
    {
      child: options.child,
      parent: options.parent,
      operation: `op:${options.child}`,
      kind: "loop",
      subject: "s1",
      isBatch: false,
      batchJson: null,
      escrow: { actions: CHILD_LIMIT, children: 1, proposals: 0 },
      wakeScope: "",
      wakeKey: "",
      wakeEvent: "",
      isWakePending: false,
      deadline: options.at + CHILD_TIMEOUT_MS,
      state: "running",
      plan: options.plan,
    },
    { serviceEpoch: 1 },
  );
}

export {
  buildLeafChildPlan,
  buildZeroCapSupervisorPlan,
  CHILD_LIMIT,
  EPOCH_LIMIT,
  FIVE_WAVES,
  openZeroCapRun,
  registerEpochOneLoop,
  runSupervisorWave,
  THIRD_EPOCH,
};
