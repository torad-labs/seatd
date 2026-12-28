import { cap, on, program, reduce, spec } from "@seatd/program";
import { expr } from "@seatd/program/expr";
import {
  type CheckObjective,
  compileProgram,
  type ExtensionPort,
  type ProgramPlan,
  type SpecMonitor,
} from "@seatd/program/reactions";
import {
  buildBenchCapability,
  buildGrandchildProposals,
  writeOpenTopologyPeers,
} from "./_living-organism-peers.ts";
import {
  buildOpenGrandchildSubSource,
  CHILD_TIMEOUT_MS,
  GRAND_TIMEOUT_MS,
  LEAF_TIMEOUT_MS,
  RESERVE_MS,
  ROOT_TIMEOUT_MS,
  subEffectsOf,
} from "./_living-organism-subprogram-grant.ts";
import {
  buildOpenChildSubSource,
  buildUngrantedSubprogramAttempt,
} from "./_living-organism-subprogram-grant-child.ts";

const BENCH_EFFECTS = {
  "bench.probe": {
    cap: "bench",
    input: { key: "string" },
    outcomes: { probed: { stdout: "string", exitCode: "number" }, probeFailed: {} },
  },
  "bench.drill": {
    cap: "bench",
    input: { key: "string" },
    outcomes: { drilled: { stdout: "string", exitCode: "number" }, drillFailed: {} },
  },
} as const;

function buildGrandAttachAndSubPorts(options: {
  readonly workDir: string;
  readonly benchCap: ReturnType<typeof cap.program>;
  readonly sealedPromotion: SpecMonitor;
}): { readonly grandSubPort: ExtensionPort; readonly grandAttachPort: ExtensionPort } {
  const { benchCap, sealedPromotion, workDir } = options;
  const leafEnvelope: CheckObjective = {
    action: "bench.probe",
    timeoutMs: LEAF_TIMEOUT_MS,
    caps: [benchCap.declaration],
    specs: [sealedPromotion],
    contract: spec({ scope: "leaf-sub-env", limit: 4, proof: "probed", effects: BENCH_EFFECTS }),
  };
  const grandSubCap = cap.subprogram("grandSub", { cwd: workDir });
  const grandSubPort: ExtensionPort = {
    id: "grandSub",
    isOpenTopology: true,
    actions: ["bench.probe", "bench.drill"],
    reserveMs: RESERVE_MS,
    child: leafEnvelope,
  };
  const grandEnvelope: CheckObjective = {
    action: "bench.probe",
    timeoutMs: GRAND_TIMEOUT_MS,
    caps: [benchCap.declaration, grandSubCap.declaration],
    specs: [sealedPromotion],
    extension: { maxProposals: 20, maxChildren: 4, maxActions: 8, maxDepth: 1, ports: [grandSubPort] },
    contract: spec({
      scope: "grand-sub-env",
      limit: 20,
      proof: "probed",
      effects: { ...BENCH_EFFECTS, ...subEffectsOf("grandSub") },
    }),
  };
  const grandAttachPort: ExtensionPort = {
    id: "grandAttach",
    isOpenTopology: true,
    actions: ["bench.probe", "bench.drill", "grandSub.run", "grandSub.spawnLoop", "grandSub.cancelLoop"],
    reserveMs: RESERVE_MS,
    child: grandEnvelope,
  };
  return { grandSubPort, grandAttachPort };
}

function buildSubprogramPortHierarchy(options: {
  readonly workDir: string;
  readonly benchCap: ReturnType<typeof cap.program>;
  readonly sealedPromotion: SpecMonitor;
}): ExtensionPort {
  const { benchCap, sealedPromotion, workDir } = options;
  const { grandAttachPort, grandSubPort } = buildGrandAttachAndSubPorts(options);
  const childSubCap = cap.subprogram("childSub", { cwd: workDir });
  const childSubPort: ExtensionPort = { ...grandSubPort, id: "childSub" };
  const childEnvelope: CheckObjective = {
    action: "bench.probe",
    timeoutMs: CHILD_TIMEOUT_MS,
    caps: [benchCap.declaration, childSubCap.declaration],
    specs: [sealedPromotion],
    extension: {
      maxProposals: 36,
      maxChildren: 8,
      maxActions: 36,
      maxDepth: 2,
      ports: [childSubPort, grandAttachPort],
    },
    contract: spec({
      scope: "child-sub-env",
      limit: 20,
      proof: "probed",
      effects: {
        ...BENCH_EFFECTS,
        ...subEffectsOf("childSub"),
        grandAttach: {
          input: { proposal: "string" },
          outcomes: { grandDone: { child: "string" }, grandRefused: { reason: "string" } },
        },
      },
    }),
  };
  return {
    id: "evolveBranch",
    isOpenTopology: true,
    actions: [
      "bench.probe",
      "bench.drill",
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
}

function buildSubGrantRootObjective(options: {
  readonly benchCap: ReturnType<typeof cap.program>;
  readonly examinerCap: ReturnType<typeof cap.program>;
  readonly sealedPromotion: SpecMonitor;
  readonly evolvePort: ExtensionPort;
}): CheckObjective {
  return {
    action: "bench.probe",
    timeoutMs: ROOT_TIMEOUT_MS,
    caps: [options.benchCap.declaration, options.examinerCap.declaration],
    specs: [options.sealedPromotion],
    extension: {
      maxProposals: 48,
      maxChildren: 12,
      maxActions: 64,
      maxDepth: 3,
      ports: [options.evolvePort],
    },
    contract: spec({
      scope: "sub-grant-root",
      limit: 6,
      proof: "certified",
      effects: {
        "bench.probe": BENCH_EFFECTS["bench.probe"],
        evolveBranch: {
          input: { proposal: "string" },
          outcomes: { branchDone: { child: "string" }, branchRefused: { reason: "string" } },
        },
        "examiner.certify": {
          cap: "examiner",
          input: { candidate: "string" },
          outcomes: { certified: { isPromoted: "boolean" } },
        },
      },
    }),
  };
}

async function buildSubprogramGrantOrganism(home: string): Promise<{
  readonly rootPlan: ProgramPlan;
  compileWithoutGrant(): ProgramPlan;
}> {
  const peers = await writeOpenTopologyPeers(home);
  const benchCap = buildBenchCapability(peers);
  const examinerCap = cap.program("examiner", {
    cmd: [process.execPath, peers.examinerScript],
    cwd: peers.workDir,
    io: "jsonl",
    actions: {
      certify: { input: { candidate: "string" }, outcomes: { certified: { isPromoted: "boolean" } } },
    },
  });
  const sealedPromotion = spec("promotion-rule", {
    isSealed: true,
    observes: ["probed"],
    state: {},
    initial: "ready",
    states: { ready: { kind: "cold", on: { probed: "ready" } } },
  });
  const proposals = buildGrandchildProposals({ ...peers, benchCap, examinerCap, sealedPromotion });
  const grandSource = buildOpenGrandchildSubSource(proposals, sealedPromotion);
  const childSource = buildOpenChildSubSource(proposals, { grandSource, sealedPromotion });
  const evolvePort = buildSubprogramPortHierarchy({ workDir: peers.workDir, benchCap, sealedPromotion });
  const childProposal = expr.lit(JSON.stringify(childSource));
  const rootPlan = compileProgram(
    program({
      name: "sub-grant-root",
      caps: [benchCap, examinerCap],
      specs: [sealedPromotion],
      initial: { childId: "", isPromoted: false },
      reducers: [
        reduce({ id: "save-child", when: "branchDone" }, { childId: "child" }),
        reduce({ id: "save-cert", when: "certified" }, { isPromoted: "isPromoted" }),
      ],
      rules: [
        on({ id: "start-probe", when: "program.started" }, ({ request }) =>
          request("bench.probe", {}, { payload: { key: expr.lit("root") } }),
        ),
        on({ id: "probe-fail", when: "probeFailed" }, ({ stop }) => stop("failure")),
        on({ id: "open-child", when: "probed", attaches: ["evolveBranch"] }, ({ attach }) =>
          attach("evolveBranch", {}, { payload: { proposal: childProposal } }),
        ),
        on({ id: "branch-fail", when: "branchRefused" }, ({ stop }) => stop("failure")),
        on({ id: "certify", when: "branchDone", reads: ["childId"] }, ({ request }) =>
          request("examiner.certify", { candidate: "childId" }),
        ),
        on({ id: "done", when: "certified" }, ({ stop }) => stop("success")),
      ],
    }),
    buildSubGrantRootObjective({ benchCap, examinerCap, sealedPromotion, evolvePort }),
  );
  return { rootPlan, compileWithoutGrant: buildUngrantedSubprogramAttempt(home) };
}

export { buildSubprogramGrantOrganism };
