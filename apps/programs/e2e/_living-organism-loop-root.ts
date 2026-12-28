import { type Controller, cap, on, program, reduce, scope, spec } from "@seatd/program";
import { expr } from "@seatd/program/expr";
import { type CheckObjective, compileProgram, type ProgramPlan } from "@seatd/program/reactions";
import { buildBranchLoopPlan, LOOP_TIMEOUT_MS, writeLoopPeerScript } from "./_living-organism-loops.ts";

function buildLoopRootObjective(options: {
  readonly rootWorker: ReturnType<typeof cap.program>;
  readonly loops: ReturnType<typeof cap.subprogram>;
  readonly controlScope: ReturnType<typeof scope.keyed>;
}): CheckObjective {
  return {
    action: "rootWorker.step",
    timeoutMs: LOOP_TIMEOUT_MS,
    caps: [options.rootWorker.declaration, options.loops.declaration],
    scopes: [options.controlScope],
    contract: spec({
      scope: "living-loop-root",
      limit: 8,
      proof: "stepDone",
      awakeables: { pruneAlpha: { cmd: "string" } },
      emits: { finishOrganism: { cmd: "string" } },
      effects: {
        "rootWorker.step": {
          cap: "rootWorker",
          input: {},
          outcomes: { stepDone: { worker: "string" } },
        },
        "loops.spawnLoop": {
          cap: "loops",
          input: {
            childRunId: "string",
            subject: "string",
            proposal: "string",
            batch: "string",
            wakeScope: "string",
            wakeKey: "string",
            wakeEvent: "string",
          },
          outcomes: {
            loopSpawned: { childRunId: "string", wakeKey: "string" },
            loopSpawnFailed: { childRunId: "string", reason: "string" },
          },
        },
        "loops.cancelLoop": {
          cap: "loops",
          input: { childRunId: "string" },
          outcomes: { loopCancelled: { childRunId: "string" } },
        },
      },
    }),
  };
}

function buildRootLoopRules(alphaPlan: ProgramPlan, betaPlan: ProgramPlan): Controller[] {
  const alphaPayload = {
    childRunId: expr.lit("loop-alpha"),
    subject: expr.lit("alpha"),
    proposal: expr.lit(JSON.stringify(alphaPlan)),
    batch: expr.lit(""),
    wakeScope: expr.lit(""),
    wakeKey: expr.lit("alpha"),
    wakeEvent: expr.lit(""),
  };
  const betaPayload = {
    childRunId: expr.lit("loop-beta"),
    subject: expr.lit("beta"),
    proposal: expr.lit(JSON.stringify(betaPlan)),
    batch: expr.lit(""),
    wakeScope: expr.lit(""),
    wakeKey: expr.lit("beta"),
    wakeEvent: expr.lit(""),
  };
  return [
    on({ id: "boot-root", when: "program.started" }, ({ request }) => request("rootWorker.step", {})),
    on({ id: "after-step", when: "stepDone", reads: ["shouldFinish"] }, ({ match, request, stop }) =>
      match([
        { guard: expr.eq(expr.state("shouldFinish"), expr.lit(true)), intent: stop("success") },
        { intent: request("loops.spawnLoop", {}, { payload: alphaPayload }) },
      ]),
    ),
    on(
      { id: "spawn-beta-or-park", when: "loopSpawned", reads: ["spawnedCount"] },
      ({ awakeable, match, request, stop }) =>
        match([
          {
            guard: expr.eq(expr.state("spawnedCount"), expr.lit(1)),
            intent: request("loops.spawnLoop", {}, { payload: betaPayload }),
          },
          { intent: awakeable("pruneAlpha", { deadlineMs: LOOP_TIMEOUT_MS, onExpire: stop("failure") }) },
        ]),
    ),
    on({ id: "spawn-failed", when: "loopSpawnFailed" }, ({ stop }) => stop("failure")),
    on({ id: "prune-alpha", when: "pruneAlpha" }, ({ request }) =>
      request("loops.cancelLoop", {}, { payload: { childRunId: expr.lit("loop-alpha") } }),
    ),
    on({ id: "after-prune", when: "loopCancelled" }, ({ awakeable, stop }) =>
      awakeable("pruneAlpha", { deadlineMs: LOOP_TIMEOUT_MS, onExpire: stop("failure") }),
    ),
    on({ id: "finish-organism", when: "finishOrganism" }, ({ request }) => request("rootWorker.step", {})),
  ];
}

async function buildMultiDayLoopOrganism(home: string): Promise<ProgramPlan> {
  const peerScript = await writeLoopPeerScript(home);
  const alphaPlan = buildBranchLoopPlan({
    home,
    peerScript,
    label: "alpha",
    serviceId: "alpha-svc",
    nestedRunId: "loop-alpha-nested",
  });
  const betaPlan = buildBranchLoopPlan({
    home,
    peerScript,
    label: "beta",
    serviceId: "beta-svc",
    nestedRunId: "loop-beta-nested",
  });
  const rootWorker = cap.program("rootWorker", {
    cmd: [process.execPath, peerScript, "root-worker"],
    cwd: home,
    io: "jsonl",
    actions: { step: { input: {}, outcomes: { stepDone: { worker: "string" } } } },
  });
  const loops = cap.subprogram("loops", { cwd: home });
  const controlScope = scope.keyed("control", {
    keyField: "cmd",
    policy: "replace-by-key",
    events: ["pruneAlpha", "finishOrganism"],
  });
  return compileProgram(
    program({
      name: "living-loop-root",
      caps: [rootWorker, loops],
      scopes: [controlScope],
      initial: { spawnedCount: 0, cancelledLoop: "", shouldFinish: false },
      reducers: [
        reduce(
          { id: "count-spawn", when: "loopSpawned" },
          {},
          { compute: { spawnedCount: expr.add(expr.state("spawnedCount"), expr.lit(1)) } },
        ),
        reduce({ id: "record-cancel", when: "loopCancelled" }, { cancelledLoop: "childRunId" }),
        reduce(
          { id: "mark-finish", when: "finishOrganism" },
          {},
          { compute: { shouldFinish: expr.lit(true) } },
        ),
      ],
      rules: buildRootLoopRules(alphaPlan, betaPlan),
    }),
    buildLoopRootObjective({ rootWorker, loops, controlScope }),
  );
}

export { buildMultiDayLoopOrganism };
