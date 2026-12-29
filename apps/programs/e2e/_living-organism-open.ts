import { cap, type Handles, on, program, reduce, spec } from "@seatd/program";
import { expr } from "@seatd/program/expr";
import {
  type CheckObjective,
  compileProgram,
  type ExtensionPort,
  type ProgramPlan,
  type Source,
  type SpecMonitor,
} from "@seatd/program/reactions";
import {
  buildBenchCapability,
  buildGrandchildProposals,
  GRAND_TIMEOUT_MS,
  type GrandchildProposals,
  writeOpenTopologyPeers,
} from "./_living-organism-peers.ts";

const ROOT_TIMEOUT_MS = 60_000;
const CHILD_TIMEOUT_MS = 35_000;
const RESERVE_MS = 500;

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

interface OpenTopologyParts {
  readonly workDir: string;
  readonly benchCap: ReturnType<typeof cap.program>;
  readonly examinerCap: ReturnType<typeof cap.program>;
  readonly sealedPromotion: SpecMonitor;
  readonly proposals: GrandchildProposals;
}

function attachGrandchildChoice(
  handles: Handles,
  proposals: GrandchildProposals,
): ReturnType<Handles["match"]> {
  const { attach, match, stop } = handles;
  const attempts = [
    proposals.rogueSealedData,
    proposals.roguePromotion,
    proposals.rogueBudget,
    proposals.rogueAllowedActions,
    proposals.honestGrandchild,
  ];
  const branches = attempts.map((candidate, idx) => ({
    guard: expr.eq(expr.state("refusals"), expr.lit(idx + 1)),
    intent: attach("grandchildDrill", {}, { payload: { proposal: expr.lit(JSON.stringify(candidate)) } }),
  }));
  return match([...branches, { intent: stop("failure") }]);
}

function buildOpenChildSource(proposals: GrandchildProposals, sealedPromotion: SpecMonitor): Source {
  return {
    name: "open-topology-child",
    limit: 8,
    timeoutMs: CHILD_TIMEOUT_MS,
    initial: { refusals: 0 },
    emits: { childAuditLogged: { refusals: "number" } },
    specs: [
      sealedPromotion,
      spec("child-audit-gate", {
        observes: ["childAuditLogged"],
        state: {},
        initial: "open",
        successStates: ["audited"],
        states: {
          open: { kind: "cold", on: { childAuditLogged: "audited" } },
          audited: { kind: "cold" },
        },
      }),
    ],
    effects: {
      grandchildDrill: {
        input: { proposal: "string" },
        outcomes: { grandDone: { child: "string" }, grandRefused: { reason: "string" } },
      },
    },
    reducers: [
      reduce(
        { id: "count-refusal", when: "grandRefused" },
        {},
        { compute: { refusals: expr.add(expr.state("refusals"), expr.lit(1)) } },
      ),
    ],
    rules: [
      on({ id: "try-rogue-1", when: "program.started", attaches: ["grandchildDrill"] }, ({ attach }) =>
        attach(
          "grandchildDrill",
          {},
          { payload: { proposal: expr.lit(JSON.stringify(proposals.rogueExam)) } },
        ),
      ),
      on(
        { id: "next-grandchild", when: "grandRefused", reads: ["refusals"], attaches: ["grandchildDrill"] },
        (handles) => attachGrandchildChoice(handles, proposals),
      ),
      on(
        { id: "after-grand-done", when: "grandDone", reads: ["refusals"], emits: ["childAuditLogged"] },
        ({ emit }) => emit("childAuditLogged", { payload: { refusals: expr.state("refusals") } }),
      ),
      on({ id: "child-probe", when: "childAuditLogged" }, ({ request }) =>
        request("bench.probe", {}, { payload: { key: expr.lit("child-final") } }),
      ),
      on({ id: "child-probe-fail", when: "probeFailed" }, ({ stop }) => stop("failure")),
      on({ id: "child-done", when: "probed" }, ({ stop }) => stop("success")),
    ],
  };
}

function buildChildExtensionPort(
  benchCap: ReturnType<typeof cap.program>,
  sealedPromotion: SpecMonitor,
): ExtensionPort {
  const grandchildEnvelope: CheckObjective = {
    action: "bench.probe",
    timeoutMs: GRAND_TIMEOUT_MS,
    caps: [benchCap.declaration],
    specs: [sealedPromotion],
    contract: spec({ scope: "grand-envelope", limit: 4, proof: "probed", effects: BENCH_EFFECTS }),
  };
  const grandchildPort: ExtensionPort = {
    id: "grandchildDrill",
    isOpenTopology: true,
    child: grandchildEnvelope,
    actions: ["bench.probe", "bench.drill"],
    reserveMs: RESERVE_MS,
  };
  const childEnvelope: CheckObjective = {
    ...grandchildEnvelope,
    timeoutMs: CHILD_TIMEOUT_MS,
    contract: spec({
      scope: "child-envelope",
      limit: 8,
      proof: "probed",
      effects: {
        ...BENCH_EFFECTS,
        grandchildDrill: {
          input: { proposal: "string" },
          outcomes: { grandDone: { child: "string" }, grandRefused: { reason: "string" } },
        },
      },
    }),
    extension: { maxProposals: 10, maxChildren: 2, maxActions: 8, maxDepth: 1, ports: [grandchildPort] },
  };
  return {
    id: "evolveBranch",
    isOpenTopology: true,
    child: childEnvelope,
    actions: ["bench.probe", "bench.drill"],
    reserveMs: RESERVE_MS,
  };
}

interface BranchRoot {
  readonly name: string;
  readonly childSource: Source;
  readonly timeoutMs: number;
  /** Its one port is `evolveBranch`. */
  readonly extension: NonNullable<CheckObjective["extension"]>;
}

function buildBranchRootObjective(
  { benchCap, examinerCap, sealedPromotion }: OpenTopologyParts,
  options: BranchRoot,
): CheckObjective {
  return {
    action: "bench.probe",
    timeoutMs: options.timeoutMs,
    caps: [benchCap.declaration, examinerCap.declaration],
    specs: [sealedPromotion],
    extension: options.extension,
    contract: spec({
      scope: options.name,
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

/** A root that probes its bench, attaches one open branch and has the examiner certify what the branch returns. */
function buildBranchRootPlan(parts: OpenTopologyParts, options: BranchRoot): ProgramPlan {
  const { benchCap, examinerCap, sealedPromotion } = parts;
  const childProposal = expr.lit(JSON.stringify(options.childSource));
  return compileProgram(
    program({
      name: options.name,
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
    buildBranchRootObjective(parts, options),
  );
}

async function buildOpenTopologyParts(home: string): Promise<OpenTopologyParts> {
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
  return { workDir: peers.workDir, benchCap, examinerCap, sealedPromotion, proposals };
}

async function buildOpenTopologyOrganism(home: string): Promise<ProgramPlan> {
  const parts = await buildOpenTopologyParts(home);
  const { benchCap, proposals, sealedPromotion } = parts;
  const childPort = buildChildExtensionPort(benchCap, sealedPromotion);
  return buildBranchRootPlan(parts, {
    name: "root-open-organism",
    childSource: buildOpenChildSource(proposals, sealedPromotion),
    timeoutMs: ROOT_TIMEOUT_MS,
    extension: { maxProposals: 14, maxChildren: 4, maxActions: 24, maxDepth: 2, ports: [childPort] },
  });
}

export type { OpenTopologyParts };
export { BENCH_EFFECTS, buildBranchRootPlan, buildOpenTopologyOrganism, buildOpenTopologyParts };
