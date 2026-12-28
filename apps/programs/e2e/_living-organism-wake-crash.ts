import { cap, on, program, reduce, scope, spec } from "@seatd/program";
import { SUBPROGRAM_OPERATIONS } from "@seatd/program/capabilities";
import { expr } from "@seatd/program/expr";
import {
  type CheckObjective,
  compileProgram,
  type ExtensionPort,
  type ProgramPlan,
} from "@seatd/program/reactions";
import { reactions } from "../src/adapters/sqlite/reactions.sqlite.ts";
import { SpawnedLoopStore } from "../src/adapters/sqlite/spawned-loops.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { LOOP_WAKE_SHAPE } from "./_living-organism-subprogram-grant.ts";

const WAKE_ROOT_TIMEOUT_MS = 60_000;
const WAKE_LOOP_TIMEOUT_MS = 25_000;
const WAKE_CLEANUP_MS = 5000;
const RESERVE_MS = 500;
const POLL_MS = 10;
const POLL_DEADLINE_MS = 20_000;

async function writeSlowDrainPeerScript(home: string): Promise<string> {
  const script = `${home}/slow-drain-peer.js`;
  await Bun.write(
    script,
    [
      "const role = process.argv[2] ?? 'worker';",
      "if (role === 'slow-service') {",
      "  const hold = () => { setTimeout(() => process.exit(0), 600); };",
      "  process.on('SIGTERM', hold);",
      "  process.on('SIGHUP', hold);",
      "}",
      "for await (const line of console) {",
      "  if (!line.trim()) continue;",
      "  const msg = JSON.parse(line);",
      "  const reply = role === 'slow-service'",
      "    ? { id: msg.id, served: 'v1', outcome: 'svcOk', fields: { ok: true } }",
      "    : { id: msg.id, outcome: 'stepDone', fields: { worker: role } };",
      "  await Bun.stdout.write(JSON.stringify(reply) + '\\n');",
      "}",
    ].join("\n"),
  );
  return script;
}

function buildWakeCrashLoopPlan(home: string, peerScript: string): ProgramPlan {
  const slowSvc = cap.service("slow-drain-svc", {
    access: "shared",
    revision: "v1",
    capacity: 2,
    queue: 4,
    cleanupMs: WAKE_CLEANUP_MS,
    cmd: [process.execPath, peerScript, "slow-service"],
    cwd: home,
    io: "jsonl",
    actions: { ping: { input: {}, outcomes: { svcOk: { ok: "boolean" } } } },
  });
  const svcClient = slowSvc.client("loopSvc", { use: ["ping"], namespace: "w", snapshot: "v1" });
  return compileProgram(
    program({
      name: "wake-crash-loop",
      caps: [svcClient],
      initial: {},
      reducers: [],
      rules: [
        on({ id: "ping", when: "program.started" }, ({ request }) => request("loopSvc.ping", {})),
        on({ id: "done", when: "svcOk" }, ({ stop }) => stop("success")),
      ],
    }),
    {
      action: "loopSvc.ping",
      timeoutMs: WAKE_LOOP_TIMEOUT_MS,
      caps: [svcClient.declaration],
      contract: spec({
        scope: "wake-crash-loop",
        limit: 2,
        proof: "svcOk",
        effects: { "loopSvc.ping": { cap: "loopSvc", input: {}, outcomes: { svcOk: { ok: "boolean" } } } },
      }),
    },
  );
}

function buildWakeCrashRootObjective(options: {
  readonly rootWorker: ReturnType<typeof cap.program>;
  readonly loops: ReturnType<typeof cap.subprogram>;
  readonly wakeScope: ReturnType<typeof scope.keyed>;
  readonly loopsPort: ExtensionPort;
}): CheckObjective {
  return {
    action: "loops.spawnLoop",
    timeoutMs: WAKE_ROOT_TIMEOUT_MS,
    caps: [options.rootWorker.declaration, options.loops.declaration],
    scopes: [options.wakeScope],
    extension: { maxProposals: 4, maxChildren: 2, maxActions: 4, maxDepth: 1, ports: [options.loopsPort] },
    contract: spec({
      scope: "wake-crash-root",
      limit: 4,
      proof: "stepDone",
      awakeables: { loopFinished: LOOP_WAKE_SHAPE },
      effects: {
        "rootWorker.step": {
          cap: "rootWorker",
          input: {},
          outcomes: { stepDone: { worker: "string" } },
        },
        "loops.spawnLoop": {
          cap: "loops",
          input: SUBPROGRAM_OPERATIONS.spawnLoop.input,
          outcomes: SUBPROGRAM_OPERATIONS.spawnLoop.outcomes,
        },
      },
    }),
  };
}

async function buildWakeCrashOrganism(home: string): Promise<ProgramPlan> {
  const peerScript = await writeSlowDrainPeerScript(home);
  const loopPlan = buildWakeCrashLoopPlan(home, peerScript);
  const rootWorker = cap.program("rootWorker", {
    cmd: [process.execPath, peerScript, "wake-root"],
    cwd: home,
    io: "jsonl",
    actions: { step: { input: {}, outcomes: { stepDone: { worker: "string" } } } },
  });
  const loops = cap.subprogram("loops", { cwd: home });
  const wakeScope = scope.keyed("wakeControl", {
    keyField: "wakeKey",
    policy: "reject-duplicate",
    events: ["loopFinished"],
  });
  const loopsPort: ExtensionPort = {
    id: "loops",
    isOpenTopology: true,
    actions: ["loopSvc.ping"],
    reserveMs: RESERVE_MS,
    child: loopPlan.objective,
  };
  const spawnPayload = {
    childRunId: expr.lit("wake-crash-loop"),
    subject: expr.lit("wake-subject"),
    proposal: expr.lit(JSON.stringify(loopPlan)),
    batch: expr.lit(""),
    wakeScope: expr.lit("wakeControl"),
    wakeKey: expr.lit("w1"),
    wakeEvent: expr.lit("loopFinished"),
  };
  return compileProgram(
    program({
      name: "wake-crash-root",
      caps: [rootWorker, loops],
      scopes: [wakeScope],
      initial: { wokeKey: "" },
      awakeables: { loopFinished: LOOP_WAKE_SHAPE },
      reducers: [reduce({ id: "save-wake", when: "loopFinished" }, { wokeKey: "wakeKey" })],
      rules: [
        on({ id: "spawn", when: "program.started" }, ({ request }) =>
          request("loops.spawnLoop", {}, { payload: spawnPayload }),
        ),
        on({ id: "spawn-fail", when: "loopSpawnFailed" }, ({ stop }) => stop("failure")),
        on({ id: "wait-wake", when: "loopSpawned" }, ({ awakeable, stop }) =>
          awakeable("loopFinished", { deadlineMs: WAKE_ROOT_TIMEOUT_MS, onExpire: stop("failure") }),
        ),
        on({ id: "after-wake", when: "loopFinished" }, ({ request }) => request("rootWorker.step", {})),
        on({ id: "finish", when: "stepDone" }, ({ stop }) => stop("success")),
      ],
    }),
    buildWakeCrashRootObjective({ rootWorker, loops, wakeScope, loopsPort }),
  );
}

async function waitForSettledBeforeWake(
  root: string,
  options: { readonly loopId: string; readonly parentId: string },
): Promise<boolean> {
  const deadline = Date.now() + POLL_DEADLINE_MS;

  async function poll(): Promise<boolean> {
    using store = new WorkflowStore(`${root}/workflows.sqlite`);
    const record = new SpawnedLoopStore(store).read(options.loopId);
    if (record?.state === "settled" && record.isWakePending) {
      const parentCut = reactions(store).read(options.parentId).cut;
      return parentCut.phase === "waiting";
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${options.loopId} settled-before-wake window`);
    }
    await Bun.sleep(POLL_MS);
    return await poll();
  }

  return await poll();
}

export { buildWakeCrashOrganism, waitForSettledBeforeWake };
