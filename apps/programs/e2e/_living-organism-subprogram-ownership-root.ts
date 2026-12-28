import { type Controller, cap, on, program, reduce, scope, spec } from "@seatd/program";
import { SUBPROGRAM_OPERATIONS } from "@seatd/program/capabilities";
import { expr } from "@seatd/program/expr";
import {
  type CheckObjective,
  compileProgram,
  type ExtensionPort,
  type ProgramPlan,
  type Source,
} from "@seatd/program/reactions";
import { writeLoopPeerScript } from "./_living-organism-loops.ts";
import {
  buildAttackerSource,
  buildLeafStepSource,
  buildParkedTargetPlan,
  fullSubEffectsOf,
  OWNER_CHILD_TIMEOUT_MS,
  OWNER_GRAND_TIMEOUT_MS,
  OWNER_LEAF_TIMEOUT_MS,
  OWNER_ROOT_TIMEOUT_MS,
  RESERVE_MS,
} from "./_living-organism-subprogram-ownership.ts";

const WORKER_EFFECT = {
  "worker.step": { cap: "worker", input: {}, outcomes: { stepDone: { worker: "string" } } },
} as const;

function buildGrandHijackPort(
  home: string,
  options: {
    readonly workerCap: ReturnType<typeof cap.program>;
    readonly leafEnvelope: CheckObjective;
  },
): { readonly grandSubPort: ExtensionPort; readonly grandHijackPort: ExtensionPort } {
  const grandSubCap = cap.subprogram("grandSub", { cwd: home });
  const grandSubPort: ExtensionPort = {
    id: "grandSub",
    isOpenTopology: true,
    actions: ["worker.step"],
    reserveMs: RESERVE_MS,
    child: { ...options.leafEnvelope, scopes: [] },
  };
  const grandEnvelope: CheckObjective = {
    action: "worker.step",
    timeoutMs: OWNER_GRAND_TIMEOUT_MS,
    caps: [options.workerCap.declaration, grandSubCap.declaration],
    extension: { maxProposals: 12, maxChildren: 2, maxActions: 4, maxDepth: 1, ports: [grandSubPort] },
    contract: spec({
      scope: "owner-grand-env",
      limit: 16,
      proof: "stepDone",
      effects: { ...WORKER_EFFECT, ...fullSubEffectsOf("grandSub") },
    }),
  };
  const grandHijackPort: ExtensionPort = {
    id: "grandHijack",
    isOpenTopology: true,
    actions: ["worker.step", "grandSub.run", "grandSub.spawnLoop", "grandSub.cancelLoop"],
    reserveMs: RESERVE_MS,
    child: grandEnvelope,
  };
  return { grandSubPort, grandHijackPort };
}

function buildChildHijackEnvelope(
  home: string,
  options: {
    readonly workerCap: ReturnType<typeof cap.program>;
    readonly grandSubPort: ExtensionPort;
    readonly grandHijackPort: ExtensionPort;
  },
): CheckObjective {
  const childSubCap = cap.subprogram("childSub", { cwd: home });
  const childSubPort: ExtensionPort = { ...options.grandSubPort, id: "childSub" };
  return {
    action: "worker.step",
    timeoutMs: OWNER_CHILD_TIMEOUT_MS,
    caps: [options.workerCap.declaration, childSubCap.declaration],
    extension: {
      maxProposals: 24,
      maxChildren: 6,
      maxActions: 24,
      maxDepth: 2,
      ports: [childSubPort, options.grandHijackPort],
    },
    contract: spec({
      scope: "owner-child-env",
      limit: 16,
      proof: "stepDone",
      effects: {
        ...WORKER_EFFECT,
        ...fullSubEffectsOf("childSub"),
        grandHijack: {
          input: { proposal: "string" },
          outcomes: { grandDone: { child: "string" }, grandRefused: { reason: "string" } },
        },
      },
    }),
  };
}

function buildOwnershipPorts(
  home: string,
  options: {
    readonly workerCap: ReturnType<typeof cap.program>;
    readonly parkedScope: ReturnType<typeof scope.keyed>;
  },
): { readonly rootSubPort: ExtensionPort; readonly childAttachPort: ExtensionPort } {
  const { parkedScope, workerCap } = options;
  const leafEnvelope: CheckObjective = {
    action: "worker.step",
    timeoutMs: OWNER_LEAF_TIMEOUT_MS,
    caps: [workerCap.declaration],
    scopes: [parkedScope],
    contract: spec({
      scope: "owner-leaf-env",
      limit: 4,
      proof: "stepDone",
      awakeables: { releaseTarget: { cmd: "string" } },
      effects: WORKER_EFFECT,
    }),
  };
  const rootSubPort: ExtensionPort = {
    id: "rootSub",
    isOpenTopology: true,
    actions: ["worker.step"],
    reserveMs: RESERVE_MS,
    child: leafEnvelope,
  };
  const { grandHijackPort, grandSubPort } = buildGrandHijackPort(home, { workerCap, leafEnvelope });
  const childEnvelope = buildChildHijackEnvelope(home, { workerCap, grandSubPort, grandHijackPort });
  const childAttachPort: ExtensionPort = {
    id: "childHijack",
    isOpenTopology: true,
    actions: [
      "worker.step",
      "childSub.run",
      "childSub.spawnLoop",
      "childSub.cancelLoop",
      "grandSub.run",
      "grandSub.spawnLoop",
      "grandSub.cancelLoop",
    ],
    reserveMs: RESERVE_MS,
    child: childEnvelope,
  };
  return { rootSubPort, childAttachPort };
}

function buildOwnerRootObjective(options: {
  readonly workerCap: ReturnType<typeof cap.program>;
  readonly rootSub: ReturnType<typeof cap.subprogram>;
  readonly rootControl: ReturnType<typeof scope.keyed>;
  readonly rootSubPort: ExtensionPort;
  readonly childAttachPort: ExtensionPort;
}): CheckObjective {
  return {
    action: "rootSub.spawnLoop",
    timeoutMs: OWNER_ROOT_TIMEOUT_MS,
    caps: [options.workerCap.declaration, options.rootSub.declaration],
    scopes: [options.rootControl],
    extension: {
      maxProposals: 32,
      maxChildren: 10,
      maxActions: 48,
      maxDepth: 3,
      ports: [options.rootSubPort, options.childAttachPort],
    },
    contract: spec({
      scope: "owner-root",
      limit: 8,
      proof: "stepDone",
      awakeables: { finishOwner: { cmd: "string" } },
      effects: {
        ...WORKER_EFFECT,
        "rootSub.spawnLoop": {
          cap: "rootSub",
          input: SUBPROGRAM_OPERATIONS.spawnLoop.input,
          outcomes: SUBPROGRAM_OPERATIONS.spawnLoop.outcomes,
        },
        childHijack: {
          input: { proposal: "string" },
          outcomes: { childDone: { child: "string" }, childRefused: { reason: "string" } },
        },
      },
    }),
  };
}

function buildOwnerRootRules(ownedLoopPlan: ProgramPlan, childSource: Source): Controller[] {
  const ownedLoopPayload = {
    childRunId: expr.lit("root-owned-loop"),
    subject: expr.lit("owned"),
    proposal: expr.lit(JSON.stringify(ownedLoopPlan)),
    batch: expr.lit(""),
    wakeScope: expr.lit(""),
    wakeKey: expr.lit(""),
    wakeEvent: expr.lit(""),
  };
  return [
    on({ id: "spawn-owned", when: "program.started" }, ({ request }) =>
      request("rootSub.spawnLoop", {}, { payload: ownedLoopPayload }),
    ),
    on({ id: "spawn-fail", when: "loopSpawnFailed" }, ({ stop }) => stop("failure")),
    on({ id: "attach-attacker", when: "loopSpawned", attaches: ["childHijack"] }, ({ attach }) =>
      attach("childHijack", {}, { payload: { proposal: expr.lit(JSON.stringify(childSource)) } }),
    ),
    on({ id: "child-fail", when: "childRefused" }, ({ stop }) => stop("failure")),
    on({ id: "park-after-child", when: "childDone" }, ({ awakeable, stop }) =>
      awakeable("finishOwner", { deadlineMs: OWNER_ROOT_TIMEOUT_MS, onExpire: stop("failure") }),
    ),
    on({ id: "on-finish", when: "finishOwner" }, ({ request }) => request("worker.step", {})),
    on({ id: "done", when: "stepDone" }, ({ stop }) => stop("success")),
  ];
}

function buildAttackerHierarchy(leafJson: string): Source {
  const targets = ["top-protected", "root-owned-loop"];
  const grandSource = buildAttackerSource({
    name: "grandchild-hijacker",
    capId: "grandSub",
    timeoutMs: OWNER_GRAND_TIMEOUT_MS,
    leafJson,
    targets,
  });
  return buildAttackerSource({
    name: "child-hijacker",
    capId: "childSub",
    timeoutMs: OWNER_CHILD_TIMEOUT_MS,
    leafJson,
    targets,
    grandSource,
  });
}

async function buildSubprogramOwnershipOrganism(home: string): Promise<{
  readonly topProtectedPlan: ProgramPlan;
  readonly ownerRootPlan: ProgramPlan;
}> {
  const peerScript = await writeLoopPeerScript(home);
  const topProtectedPlan = buildParkedTargetPlan(home, {
    peerScript,
    name: "top-protected",
    timeoutMs: OWNER_ROOT_TIMEOUT_MS,
  });
  const ownedLoopPlan = buildParkedTargetPlan(home, { peerScript, name: "root-owned-loop" });
  const childSource = buildAttackerHierarchy(JSON.stringify(buildLeafStepSource()));
  const workerCap = cap.program("worker", {
    cmd: [process.execPath, peerScript, "shared-worker"],
    cwd: home,
    io: "jsonl",
    actions: { step: { input: {}, outcomes: { stepDone: { worker: "string" } } } },
  });
  const rootSub = cap.subprogram("rootSub", { cwd: home });
  const parkedScope = scope.keyed("targetControl", {
    keyField: "cmd",
    policy: "replace-by-key",
    events: ["releaseTarget"],
  });
  const rootControl = scope.keyed("ownerControl", {
    keyField: "cmd",
    policy: "replace-by-key",
    events: ["finishOwner"],
  });
  const { childAttachPort, rootSubPort } = buildOwnershipPorts(home, { workerCap, parkedScope });
  const ownerRootPlan = compileProgram(
    program({
      name: "owner-root",
      caps: [workerCap, rootSub],
      scopes: [rootControl],
      initial: { childId: "", shouldFinish: false },
      effects: {
        childHijack: {
          input: { proposal: "string" },
          outcomes: { childDone: { child: "string" }, childRefused: { reason: "string" } },
        },
      },
      reducers: [
        reduce({ id: "save-child", when: "childDone" }, { childId: "child" }),
        reduce({ id: "mark-finish", when: "finishOwner" }, {}, { compute: { shouldFinish: expr.lit(true) } }),
      ],
      rules: buildOwnerRootRules(ownedLoopPlan, childSource),
    }),
    buildOwnerRootObjective({ workerCap, rootSub, rootControl, rootSubPort, childAttachPort }),
  );
  return { topProtectedPlan, ownerRootPlan };
}

export { buildSubprogramOwnershipOrganism };
