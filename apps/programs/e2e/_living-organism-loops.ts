import { type Capability, type Controller, cap, on, program, reduce, scope, spec } from "@seatd/program";
import { expr } from "@seatd/program/expr";
import { type CheckObjective, compileProgram, type ProgramPlan } from "@seatd/program/reactions";

const LOOP_TIMEOUT_MS = 60_000;
const CLEANUP_MS = 5000;

async function writeLoopPeerScript(home: string): Promise<string> {
  const peerScript = `${home}/loop-worker-peer.js`;
  await Bun.write(
    peerScript,
    [
      "const role = process.argv[2] ?? 'worker';",
      "const revision = process.argv[3] ?? 'v1';",
      "for await (const line of console) {",
      "  if (!line.trim()) continue;",
      "  const msg = JSON.parse(line);",
      "  if (role === 'service') {",
      "    await Bun.stdout.write(JSON.stringify({ id: msg.id, served: revision, outcome: 'serviceReady', fields: { tag: revision } }) + '\\n');",
      "  } else {",
      "    await Bun.stdout.write(JSON.stringify({ id: msg.id, outcome: 'stepDone', fields: { worker: role } }) + '\\n');",
      "  }",
      "}",
    ].join("\n"),
  );
  return peerScript;
}

function buildNestedWorkerLoopPlan(home: string, peerScript: string, label: string): ProgramPlan {
  const worker = cap.program(`${label}NestedWorker`, {
    cmd: [process.execPath, peerScript, `${label}-nested`],
    cwd: home,
    io: "jsonl",
    actions: { step: { input: {}, outcomes: { stepDone: { worker: "string" } } } },
  });
  const controlScope = scope.keyed("nestedControl", {
    keyField: "cmd",
    policy: "reject-duplicate",
    events: ["nestedStop"],
  });
  const objective: CheckObjective = {
    action: `${label}NestedWorker.step`,
    timeoutMs: LOOP_TIMEOUT_MS,
    caps: [worker.declaration],
    scopes: [controlScope],
    contract: spec({
      scope: `${label}-nested`,
      limit: 4,
      proof: "stepDone",
      awakeables: { nestedStop: { cmd: "string" } },
      effects: {
        [`${label}NestedWorker.step`]: {
          cap: `${label}NestedWorker`,
          input: {},
          outcomes: { stepDone: { worker: "string" } },
        },
      },
    }),
  };
  return compileProgram(
    program({
      name: `${label}-nested-loop`,
      caps: [worker],
      scopes: [controlScope],
      initial: { steps: 0, shouldClose: false },
      reducers: [
        reduce(
          { id: "inc-nested", when: "stepDone" },
          {},
          { compute: { steps: expr.add(expr.state("steps"), expr.lit(1)) } },
        ),
        reduce(
          { id: "mark-nested-close", when: "nestedStop" },
          {},
          { compute: { shouldClose: expr.lit(true) } },
        ),
      ],
      rules: [
        on({ id: "start-nested", when: "program.started" }, ({ request }) =>
          request(`${label}NestedWorker.step`, {}),
        ),
        on({ id: "park-nested", when: "stepDone", reads: ["shouldClose"] }, ({ awakeable, match, stop }) =>
          match([
            { guard: expr.eq(expr.state("shouldClose"), expr.lit(true)), intent: stop("success") },
            { intent: awakeable("nestedStop", { deadlineMs: LOOP_TIMEOUT_MS, onExpire: stop("failure") }) },
          ]),
        ),
        on({ id: "end-nested", when: "nestedStop" }, ({ request }) =>
          request(`${label}NestedWorker.step`, {}),
        ),
      ],
    }),
    objective,
  );
}

function buildBranchLoopObjective(options: {
  readonly label: "alpha" | "beta";
  readonly worker: ReturnType<typeof cap.program>;
  readonly svcClient: { readonly declaration: Capability };
  readonly nestedSub: ReturnType<typeof cap.subprogram>;
  readonly controlScope: ReturnType<typeof scope.keyed>;
}): CheckObjective {
  const { controlScope, label, nestedSub, svcClient, worker } = options;
  return {
    action: `${label}Svc.ping`,
    timeoutMs: LOOP_TIMEOUT_MS,
    caps: [worker.declaration, svcClient.declaration, nestedSub.declaration],
    scopes: [controlScope],
    contract: spec({
      scope: `loop-${label}`,
      limit: 8,
      proof: "stepDone",
      awakeables: { tick: { cmd: "string" } },
      emits: { closeLoop: { cmd: "string" } },
      effects: {
        [`${label}Svc.ping`]: {
          cap: `${label}Svc`,
          input: {},
          outcomes: { serviceReady: { tag: "string" } },
        },
        [`${label}Worker.step`]: {
          cap: `${label}Worker`,
          input: {},
          outcomes: { stepDone: { worker: "string" } },
        },
        [`${label}Nested.spawnLoop`]: {
          cap: `${label}Nested`,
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
      },
    }),
  };
}

function buildBranchLoopRules(
  label: "alpha" | "beta",
  nestedRunId: string,
  options: { readonly nestedPlan: ProgramPlan },
): Controller[] {
  const spawnPayload = {
    childRunId: expr.lit(nestedRunId),
    subject: expr.lit(nestedRunId),
    proposal: expr.lit(JSON.stringify(options.nestedPlan)),
    batch: expr.lit(""),
    wakeScope: expr.lit(""),
    wakeKey: expr.lit(nestedRunId),
    wakeEvent: expr.lit(""),
  };
  return [
    on({ id: "ping-service", when: "program.started" }, ({ request }) => request(`${label}Svc.ping`, {})),
    on({ id: "step-worker", when: "serviceReady" }, ({ request }) => request(`${label}Worker.step`, {})),
    on(
      { id: "spawn-or-park", when: "stepDone", reads: ["nestedChild", "shouldClose"] },
      ({ awakeable, match, request, stop }) =>
        match([
          { guard: expr.eq(expr.state("shouldClose"), expr.lit(true)), intent: stop("success") },
          {
            guard: expr.eq(expr.state("nestedChild"), expr.lit("")),
            intent: request(`${label}Nested.spawnLoop`, {}, { payload: spawnPayload }),
          },
          { intent: awakeable("tick", { deadlineMs: LOOP_TIMEOUT_MS, onExpire: stop("failure") }) },
        ]),
    ),
    on({ id: "park-after-nested", when: "loopSpawned" }, ({ awakeable, stop }) =>
      awakeable("tick", { deadlineMs: LOOP_TIMEOUT_MS, onExpire: stop("failure") }),
    ),
    on({ id: "fail-nested-spawn", when: "loopSpawnFailed" }, ({ stop }) => stop("failure")),
    on({ id: "on-tick", when: "tick" }, ({ request }) => request(`${label}Worker.step`, {})),
    on({ id: "on-close", when: "closeLoop" }, ({ request }) => request(`${label}Worker.step`, {})),
  ];
}

function buildBranchLoopPlan(options: {
  readonly home: string;
  readonly peerScript: string;
  readonly label: "alpha" | "beta";
  readonly serviceId: string;
  readonly nestedRunId: string;
}): ProgramPlan {
  const { home, label, nestedRunId, peerScript, serviceId } = options;
  const nestedPlan = buildNestedWorkerLoopPlan(home, peerScript, label);
  const worker = cap.program(`${label}Worker`, {
    cmd: [process.execPath, peerScript, `${label}-worker`],
    cwd: home,
    io: "jsonl",
    actions: { step: { input: {}, outcomes: { stepDone: { worker: "string" } } } },
  });
  const sharedSvc = cap.service(serviceId, {
    access: "shared",
    revision: "v1",
    capacity: 2,
    queue: 4,
    cleanupMs: CLEANUP_MS,
    cmd: [process.execPath, peerScript, "service", "v1"],
    cwd: home,
    io: "jsonl",
    actions: { ping: { input: {}, outcomes: { serviceReady: { tag: "string" } } } },
  });
  const svcClient = sharedSvc.client(`${label}Svc`, { use: ["ping"], namespace: label, snapshot: "v1" });
  const nestedSub = cap.subprogram(`${label}Nested`, { cwd: home, dependsOn: [`${label}Svc`] });
  const controlScope = scope.keyed("loopControl", {
    keyField: "cmd",
    policy: "replace-by-key",
    events: ["tick", "closeLoop"],
  });
  return compileProgram(
    program({
      name: `loop-${label}`,
      caps: [worker, svcClient, nestedSub],
      scopes: [controlScope],
      initial: { ticks: 0, nestedChild: "", shouldClose: false },
      reducers: [
        reduce({ id: "save-nested", when: "loopSpawned" }, { nestedChild: "childRunId" }),
        reduce(
          { id: "count-tick", when: "stepDone" },
          {},
          { compute: { ticks: expr.add(expr.state("ticks"), expr.lit(1)) } },
        ),
        reduce({ id: "mark-close", when: "closeLoop" }, {}, { compute: { shouldClose: expr.lit(true) } }),
      ],
      rules: buildBranchLoopRules(label, nestedRunId, { nestedPlan }),
    }),
    buildBranchLoopObjective({ label, worker, svcClient, nestedSub, controlScope }),
  );
}

export { buildBranchLoopPlan, LOOP_TIMEOUT_MS, writeLoopPeerScript };
