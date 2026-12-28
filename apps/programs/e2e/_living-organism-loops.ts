import { type Capability, type Controller, cap, on, program, reduce, scope, spec } from "@seatd/program";
import { SUBPROGRAM_OPERATIONS } from "@seatd/program/capabilities";
import { expr } from "@seatd/program/expr";
import {
  type CheckObjective,
  compileProgram,
  type ExtensionPort,
  type ProgramPlan,
} from "@seatd/program/reactions";

const ROOT_LOOP_TIMEOUT_MS = 120_000;
const BRANCH_LOOP_TIMEOUT_MS = 60_000;
const NESTED_LOOP_TIMEOUT_MS = 25_000;
const PORT_RESERVE_MS = 500;
const CLEANUP_MS = 5000;

interface BranchLoopBundle {
  readonly plan: ProgramPlan;
  readonly caps: readonly Capability[];
  readonly nestedPort: ExtensionPort;
  readonly allowedActions: readonly string[];
}

async function writeLoopPeerScript(home: string): Promise<string> {
  const peerScript = `${home}/loop-worker-peer.js`;
  const lines = [
    "const [role = 'worker', rev = 'v1'] = process.argv.slice(2);",
    "for await (const line of console) {",
    "  if (!line.trim()) continue;",
    "  const { id } = JSON.parse(line);",
    "  const reply = role === 'service'",
    "    ? { id, served: rev, outcome: 'serviceReady', fields: { tag: rev } }",
    "    : { id, outcome: 'stepDone', fields: { worker: role } };",
    "  await Bun.stdout.write(JSON.stringify(reply) + '\\n');",
    "}",
  ];
  await Bun.write(peerScript, lines.join("\n"));
  return peerScript;
}

function buildNestedLoopObjective(
  label: string,
  options: {
    readonly worker: ReturnType<typeof cap.program>;
    readonly controlScope: ReturnType<typeof scope.keyed>;
  },
): CheckObjective {
  return {
    action: `${label}NestedWorker.step`,
    timeoutMs: NESTED_LOOP_TIMEOUT_MS,
    caps: [options.worker.declaration],
    scopes: [options.controlScope],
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
}

function buildNestedWorkerLoopPlan(
  home: string,
  options: { readonly peerScript: string; readonly label: string },
): ProgramPlan {
  const { label, peerScript } = options;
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
            {
              intent: awakeable("nestedStop", {
                deadlineMs: NESTED_LOOP_TIMEOUT_MS,
                onExpire: stop("failure"),
              }),
            },
          ]),
        ),
        on({ id: "end-nested", when: "nestedStop" }, ({ request }) =>
          request(`${label}NestedWorker.step`, {}),
        ),
      ],
    }),
    buildNestedLoopObjective(label, { worker, controlScope }),
  );
}

function buildBranchLoopObjective(options: {
  readonly label: "alpha" | "beta";
  readonly worker: ReturnType<typeof cap.program>;
  readonly svcClient: { readonly declaration: Capability };
  readonly nestedSub: ReturnType<typeof cap.subprogram>;
  readonly nestedPort: ExtensionPort;
  readonly controlScope: ReturnType<typeof scope.keyed>;
}): CheckObjective {
  const { controlScope, label, nestedPort, nestedSub, svcClient, worker } = options;
  return {
    action: `${label}Svc.ping`,
    timeoutMs: BRANCH_LOOP_TIMEOUT_MS,
    caps: [worker.declaration, svcClient.declaration, nestedSub.declaration],
    scopes: [controlScope],
    extension: { maxProposals: 4, maxChildren: 2, maxActions: 8, maxDepth: 1, ports: [nestedPort] },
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
          input: SUBPROGRAM_OPERATIONS.spawnLoop.input,
          outcomes: SUBPROGRAM_OPERATIONS.spawnLoop.outcomes,
        },
      },
    }),
  };
}

function buildBranchLoopRules(label: "alpha" | "beta", nestedRunId: string, plan: ProgramPlan): Controller[] {
  const spawnPayload = {
    childRunId: expr.lit(nestedRunId),
    subject: expr.lit(nestedRunId),
    proposal: expr.lit(JSON.stringify(plan)),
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
          { intent: awakeable("tick", { deadlineMs: BRANCH_LOOP_TIMEOUT_MS, onExpire: stop("failure") }) },
        ]),
    ),
    on({ id: "park-after-nested", when: "loopSpawned" }, ({ awakeable, stop }) =>
      awakeable("tick", { deadlineMs: BRANCH_LOOP_TIMEOUT_MS, onExpire: stop("failure") }),
    ),
    on({ id: "fail-nested-spawn", when: "loopSpawnFailed" }, ({ stop }) => stop("failure")),
    on({ id: "on-tick", when: "tick" }, ({ request }) => request(`${label}Worker.step`, {})),
    on({ id: "on-close", when: "closeLoop" }, ({ request }) => request(`${label}Worker.step`, {})),
  ];
}

function createBranchLoopCapabilities(options: {
  readonly home: string;
  readonly peerScript: string;
  readonly label: "alpha" | "beta";
  readonly serviceId: string;
}): {
  readonly worker: ReturnType<typeof cap.program>;
  readonly svcClient: ReturnType<ReturnType<typeof cap.service>["client"]>;
  readonly nestedSub: ReturnType<typeof cap.subprogram>;
  readonly controlScope: ReturnType<typeof scope.keyed>;
} {
  const { home, label, peerScript, serviceId } = options;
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
  return { worker, svcClient, nestedSub, controlScope };
}

function buildBranchLoopBundle(options: {
  readonly home: string;
  readonly peerScript: string;
  readonly label: "alpha" | "beta";
  readonly serviceId: string;
  readonly nestedRunId: string;
}): BranchLoopBundle {
  const { home, label, nestedRunId, peerScript } = options;
  const nestedPlan = buildNestedWorkerLoopPlan(home, { peerScript, label });
  const nestedPort: ExtensionPort = {
    id: `${label}Nested`,
    isOpenTopology: true,
    actions: [`${label}NestedWorker.step`],
    reserveMs: PORT_RESERVE_MS,
    child: nestedPlan.objective,
  };
  const { controlScope, nestedSub, svcClient, worker } = createBranchLoopCapabilities(options);
  const plan = compileProgram(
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
      rules: buildBranchLoopRules(label, nestedRunId, nestedPlan),
    }),
    buildBranchLoopObjective({ label, worker, svcClient, nestedSub, nestedPort, controlScope }),
  );
  const allowedActions = [
    `${label}Svc.ping`,
    `${label}Worker.step`,
    `${label}Nested.spawnLoop`,
    `${label}Nested.run`,
    `${label}Nested.cancelLoop`,
    `${label}NestedWorker.step`,
  ];
  const caps = [worker.declaration, svcClient.declaration, nestedSub.declaration];
  return { plan, caps, nestedPort, allowedActions };
}

export type { BranchLoopBundle };
export {
  BRANCH_LOOP_TIMEOUT_MS,
  buildBranchLoopBundle,
  PORT_RESERVE_MS,
  ROOT_LOOP_TIMEOUT_MS,
  writeLoopPeerScript,
};
