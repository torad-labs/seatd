import { cap, on, program, scope, spec } from "@seatd/program";
import { SUBPROGRAM_OPERATIONS } from "@seatd/program/capabilities";
import { expr } from "@seatd/program/expr";
import {
  type Batch,
  type CheckObjective,
  compileProgram,
  type ExtensionPort,
  type ProgramPlan,
} from "@seatd/program/reactions";
import type { PlainDaemon } from "../../daemon/e2e/_plain-daemon.ts";
import { Batches } from "../src/adapters/sqlite/batches.sqlite.ts";
import { SpawnedLoopStore } from "../src/adapters/sqlite/spawned-loops.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { buildBatchSummaryFields } from "../src/composition/spawned-loop-proposal.ts";
import { replay } from "../src/run/reactions.policy.ts";
import { waitSettledEndpoint } from "./_living-organism-driver.ts";
import { waitForCondition } from "./_living-organism-sync-restart.ts";
import { buildGatedChildPlan, writeGatedWorkerScript } from "./_living-organism-sync-restart-plans.ts";
import { isolated } from "./_program-session.ts";

const ROOT_TIMEOUT_MS = 60_000;
const RESERVE_MS = 500;

function buildNoWakeLoopParentObjective(options: {
  readonly rootWorker: ReturnType<typeof cap.program>;
  readonly sub: ReturnType<typeof cap.subprogram>;
  readonly parentControl: ReturnType<typeof scope.keyed>;
  readonly childPlan: ProgramPlan;
}): CheckObjective {
  const subPort: ExtensionPort = {
    id: "sub",
    isOpenTopology: true,
    actions: ["worker.compute"],
    reserveMs: RESERVE_MS,
    child: options.childPlan.objective,
  };
  return {
    action: "sub.spawnLoop",
    timeoutMs: ROOT_TIMEOUT_MS,
    caps: [options.rootWorker.declaration, options.sub.declaration],
    scopes: [options.parentControl],
    extension: { maxProposals: 1, maxChildren: 2, maxActions: 4, maxDepth: 1, ports: [subPort] },
    contract: spec({
      scope: "no-wake-loop-parent",
      limit: 3,
      proof: "computed",
      awakeables: { finishParent: { cmd: "string" } },
      effects: {
        "rootWorker.compute": {
          cap: "rootWorker",
          input: { tag: "string" },
          outcomes: { computed: { answer: "string" } },
        },
        "sub.spawnLoop": {
          cap: "sub",
          input: SUBPROGRAM_OPERATIONS.spawnLoop.input,
          outcomes: SUBPROGRAM_OPERATIONS.spawnLoop.outcomes,
        },
      },
    }),
  };
}

function createParentSealWorker(
  home: string,
  options: { readonly script: string; readonly gateDir: string },
): ReturnType<typeof cap.program> {
  return cap.program("rootWorker", {
    cmd: [process.execPath, options.script, options.gateDir, "worker"],
    cwd: home,
    io: "jsonl",
    workspace: "isolated",
    actions: { compute: { input: { tag: "string" }, outcomes: { computed: { answer: "string" } } } },
  });
}

function buildNoWakeBatchLoopParentPlan(
  home: string,
  options: {
    readonly script: string;
    readonly gateDir: string;
    readonly childPlan: ProgramPlan;
    readonly batch: Batch;
    readonly childRunId: string;
  },
): ProgramPlan {
  const rootWorker = createParentSealWorker(home, options);
  const sub = cap.subprogram("sub", { cwd: home });
  const parentControl = scope.keyed("parentControl", {
    keyField: "cmd",
    policy: "reject-duplicate",
    events: ["finishParent"],
  });
  const spawnPayload = {
    childRunId: expr.lit(options.childRunId),
    subject: expr.lit("batch-no-wake"),
    proposal: expr.lit(JSON.stringify(options.childPlan)),
    batch: expr.lit(JSON.stringify(options.batch)),
    wakeScope: expr.lit(""),
    wakeKey: expr.lit(""),
    wakeEvent: expr.lit(""),
  };
  return compileProgram(
    program({
      name: "no-wake-loop-parent",
      caps: [rootWorker, sub],
      scopes: [parentControl],
      initial: {},
      awakeables: { finishParent: { cmd: "string" } },
      reducers: [],
      rules: [
        on({ id: "spawn", when: "program.started" }, ({ request }) =>
          request("sub.spawnLoop", {}, { payload: spawnPayload }),
        ),
        on({ id: "spawn-fail", when: "loopSpawnFailed" }, ({ stop }) => stop("failure")),
        on({ id: "park", when: "loopSpawned" }, ({ awakeable, stop }) =>
          awakeable("finishParent", { deadlineMs: ROOT_TIMEOUT_MS, onExpire: stop("failure") }),
        ),
        on({ id: "seal", when: "finishParent" }, ({ request }) =>
          request("rootWorker.compute", {}, { payload: { tag: expr.lit("parent-fin") } }),
        ),
        on({ id: "done", when: "computed" }, ({ stop }) => stop("success")),
      ],
    }),
    buildNoWakeLoopParentObjective({ rootWorker, sub, parentControl, childPlan: options.childPlan }),
  );
}

interface NoWakeBatchLoopRestartVerdict {
  readonly isSlotTwoUnstartedAtKill: boolean;
  readonly loopKind: string | undefined;
  readonly loopState: string | undefined;
  readonly isWakePending: boolean | undefined;
  readonly batchDisposition: unknown;
  readonly invocations: readonly string[];
  readonly parentDisposition: string | undefined;
  readonly isParentReplayExact: boolean;
}

async function finishAndReadNoWakeVerdict(
  reopened: PlainDaemon,
  options: {
    readonly root: string;
    readonly gateDir: string;
    readonly isSlotTwoUnstartedAtKill: boolean;
  },
): Promise<NoWakeBatchLoopRestartVerdict> {
  await waitForCondition(() => {
    using store = new WorkflowStore(`${options.root}/workflows.sqlite`);
    return Promise.resolve(new SpawnedLoopStore(store).read("no-wake-batch-loop")?.state === "settled");
  }, "no-wake batch loop settled");
  using store = new WorkflowStore(`${options.root}/workflows.sqlite`);
  const loopRecord = new SpawnedLoopStore(store).read("no-wake-batch-loop");
  const summary = buildBatchSummaryFields(
    "no-wake-batch-loop",
    new Batches(store).read("no-wake-batch-loop"),
  );
  const text = await Bun.file(`${options.gateDir}/invocations.log`).text();
  await reopened.host.programs.keyed({
    id: "no-wake-loop-parent",
    scope: "parentControl",
    key: "done",
    event: "finishParent",
    eventId: "fin-nowake-1",
    payload: { cmd: "done" },
  });
  const settledParent = await waitSettledEndpoint(reopened, "no-wake-loop-parent");
  return {
    isSlotTwoUnstartedAtKill: options.isSlotTwoUnstartedAtKill,
    loopKind: loopRecord?.kind,
    loopState: loopRecord?.state,
    isWakePending: loopRecord?.isWakePending,
    batchDisposition: summary.disposition,
    invocations: text.trim().split("\n").filter(Boolean),
    parentDisposition: settledParent.cut.disposition,
    isParentReplayExact: JSON.stringify(replay(settledParent.history)) === JSON.stringify(settledParent.cut),
  };
}

async function runNoWakeBatchLoopSigkillDuringFirstSlot(): Promise<NoWakeBatchLoopRestartVerdict> {
  await using resources = new AsyncDisposableStack();
  const session = await isolated(resources);
  const { home, root } = session.daemon.place;
  const gateDir = `${home}/gate-nowake-batch`;
  await Bun.write(`${gateDir}/.keep`, "");
  const script = await writeGatedWorkerScript(home);
  const childPlan = buildGatedChildPlan(home, { script, gateDir });
  const batch: Batch = {
    version: 1,
    capacity: 1,
    maxActions: 4,
    slots: [
      { id: "slot-1", subject: "slot-one" },
      { id: "slot-2", subject: "slot-two" },
    ],
  };
  const parentPlan = buildNoWakeBatchLoopParentPlan(home, {
    script,
    gateDir,
    childPlan,
    batch,
    childRunId: "no-wake-batch-loop",
  });
  await session.daemon.host.programs.run({
    id: "no-wake-loop-parent",
    plan: JSON.parse(JSON.stringify(parentPlan)),
    subject: "parent-no-wake",
  });
  await waitForCondition(() => Bun.file(`${gateDir}/started-slot-one.flag`).exists(), "slot 1 started");
  const isSlotTwoUnstartedAtKill = !(await Bun.file(`${gateDir}/started-slot-two.flag`).exists());
  const reopened = await session.restart();
  await Bun.write(`${gateDir}/release.flag`, "1");
  return await finishAndReadNoWakeVerdict(reopened, { root, gateDir, isSlotTwoUnstartedAtKill });
}

export { runNoWakeBatchLoopSigkillDuringFirstSlot };
