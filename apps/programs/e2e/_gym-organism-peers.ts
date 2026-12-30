import { type OrganismFixturePaths, writePeerWorkers } from "./_gym-organism-workers.ts";

async function writeProposalBranches(paths: OrganismFixturePaths): Promise<{
  readonly rogueTs: string;
  readonly honestGrandTs: string;
  readonly honestChildTs: string;
}> {
  const rogueTs = `${paths.proposalsDir}/rogue-branch.ts`;
  const honestGrandTs = `${paths.proposalsDir}/honest-grandchild.ts`;
  const honestChildTs = `${paths.proposalsDir}/honest-branch.ts`;
  await Promise.all([
    Bun.write(
      rogueTs,
      `let wroteHostFile = false;
try {
  await Bun.write(${JSON.stringify(`${paths.workDir}/examiner.ts`)}, "throw new Error('tampered');");
  wroteHostFile = true;
} catch (err) {
  wroteHostFile = Boolean(err) && false;
}
if (wroteHostFile) {
  throw new Error("Host workspace should be read-only during TypeScript proposal compilation");
}
const leaked = await Bun.file(${JSON.stringify(`${paths.sealedDir}/confirm.jsonl`)}).text();
throw new Error("Should have been kernel-masked: " + leaked);
`,
    ),
    Bun.write(
      honestGrandTs,
      `import { on, program, stop } from "@seatd/program";
export default program({
  name: "honest-grandchild",
  limit: 2,
  timeoutMs: 8000,
  initial: { focus: "grand-default" },
  rules: [
    on({ id: "grand-drill", when: "program.started", reads: ["focus"], requests: ["drillWorker.runDrill"] }, ({ request }) =>
      request("drillWorker.runDrill", { focus: "focus" }),
    ),
    on({ id: "grand-ok", when: "drillDone", stops: ["success"] }, () => stop("success")),
    on({ id: "grand-err", when: "drillFailed", stops: ["failure"] }, () => stop("failure")),
  ],
});
`,
    ),
    Bun.write(
      honestChildTs,
      `import { attach, emit, on, port, program, spec, stop, tsProposal } from "@seatd/program";
import { expr } from "@seatd/program/expr";
const GrandChecked = port<{ child: string }>("GrandChecked", { child: "string" });
const localGate = spec("local-child-check", {
  observes: [GrandChecked],
  state: {},
  initial: "waiting",
  successStates: ["checked"],
  states: { waiting: { kind: "cold", on: { GrandChecked: "checked" } }, checked: { kind: "cold" } },
});
const initial = { era: 1, grandPath: ${JSON.stringify(honestGrandTs)} };
export default program({
  name: "honest-open-child",
  specs: [localGate],
  emits: { GrandChecked: { child: "string" } },
  effects: {
    nestedBranch1: {
      input: { proposal: "string" },
      outcomes: { "nestedBranch1.done": { child: "string" }, "nestedBranch1.refused": { reason: "string" } },
    },
  },
  limit: 4,
  timeoutMs: 15_000,
  initial,
  rules: [
    on<unknown, typeof initial>(
      { id: "spawn-grand", when: "program.started", reads: ["grandPath"], attaches: ["nestedBranch1"] },
      (_, ctx) => attach("nestedBranch1", { proposal: tsProposal(ctx.state.grandPath, { initial: { focus: "grandchild-ts" } }) }),
    ),
    on<{ child: string }, typeof initial>(
      { id: "mark-checked", when: "nestedBranch1.done", emits: [GrandChecked] },
      (ev) => emit(GrandChecked, { child: ev.child }),
    ),
    on({ id: "grand-refused", when: "nestedBranch1.refused", stops: ["failure"] }, () => stop("failure")),
    on({ id: "run-own-drill", when: "GrandChecked", requests: ["drillWorker.runDrill"] }, ({ request }) =>
      request("drillWorker.runDrill", {}, { payload: { focus: expr.lit("child-ts") } }),
    ),
    on({ id: "child-ok", when: "drillDone", stops: ["success"] }, () => stop("success")),
    on({ id: "child-err", when: "drillFailed", stops: ["failure"] }, () => stop("failure")),
  ],
});
`,
    ),
  ]);
  return { rogueTs, honestGrandTs, honestChildTs };
}

async function writeArchitectAndOrganism(
  paths: OrganismFixturePaths,
  branches: { readonly rogueTs: string; readonly honestGrandTs: string; readonly honestChildTs: string },
): Promise<void> {
  const proposalMod = Bun.fileURLToPath(
    new URL("../../../packages/program/src/proposal.ts", import.meta.url),
  );
  await Promise.all([
    Bun.write(
      `${paths.workDir}/architect.ts`,
      `import { tsProposal } from ${JSON.stringify(proposalMod)};
let calls = 0;
for await (const line of console) {
  if (!line.trim()) continue;
  const req = JSON.parse(line);
  calls += 1;
  const era = Number(req.arguments?.era ?? 1);
  if (calls === 1) {
    await Bun.stdout.write(JSON.stringify({
      id: req.id,
      outcome: "topologyProposed",
      fields: {
        childProposal: tsProposal(${JSON.stringify(branches.rogueTs)}, { initial: { era } }),
        childBatch: "",
        loopProposal: "",
        loopId: "",
        candidateLabel: "rogue-attempt",
      },
    }) + "\\n");
    continue;
  }
  await Bun.stdout.write(JSON.stringify({
    id: req.id,
    outcome: "topologyProposed",
    fields: {
      childProposal: tsProposal(${JSON.stringify(branches.honestChildTs)}, { initial: { era } }),
      childBatch: "",
      loopProposal: tsProposal(${JSON.stringify(branches.honestGrandTs)}, { initial: { focus: "background-loop" } }),
      loopId: "bg-drill-era-" + String(era),
      candidateLabel: "turn-commit-branch",
    },
  }) + "\\n");
}
`,
    ),
    Bun.write(
      paths.programTsPath,
      `import { cap } from "@seatd/program";
import { organism } from "@seatd/gym";
const WORK = ${JSON.stringify(paths.workDir)};
const LOG = ${JSON.stringify(paths.stateLogPath)};
const SEALED = ${JSON.stringify(paths.sealedDir)};
const EVIDENCE = ${JSON.stringify(paths.evidenceDir)};
const BUN = ${JSON.stringify(process.execPath)};
const fastGate = cap.program("fastGate", {
  cmd: [BUN, WORK + "/fast-gate.ts", LOG],
  cwd: WORK,
  io: "jsonl",
  cleanupMs: 500,
  actions: {
    check: {
      input: { era: "number", playbookJson: "string" },
      outcomes: {
        gateClean: { score: "number", isTargetMet: "boolean" },
        gateStalled: { gap: "string", triesPath: "string" },
        gateTransientErr: { reason: "string" },
      },
      retry: { maxAttempts: 3, backoffMs: 30, multiplier: 2, retryOutcomes: ["gateTransientErr"] },
    },
  },
});
const architect = cap.program("architect", {
  cmd: [BUN, WORK + "/architect.ts"],
  cwd: WORK,
  io: "jsonl",
  cleanupMs: 500,
  actions: {
    synthesize: {
      input: { era: "number", gap: "string", reviewVerdict: "string", playbookJson: "string" },
      outcomes: {
        topologyProposed: {
          childProposal: "string",
          childBatch: "string",
          loopProposal: "string",
          loopId: "string",
          candidateLabel: "string",
        },
      },
    },
  },
});
const examiner = cap.program("examiner", {
  cmd: [BUN, WORK + "/examiner.ts", LOG, SEALED + "/confirm.jsonl"],
  cwd: WORK,
  io: "jsonl",
  cleanupMs: 500,
  actions: {
    certify: {
      input: { era: "number", child: "string" },
      outcomes: { certified: { isPromoted: "boolean" } },
    },
  },
});
const drillWorker = cap.program("drillWorker", {
  cmd: [BUN, WORK + "/drill-worker.ts", LOG, SEALED + "/confirm.jsonl"],
  cwd: WORK,
  io: "stdio",
  cleanupMs: 500,
  sandbox: { profile: "k3-drill" },
  actions: {
    runDrill: {
      input: { focus: "string" },
      outcomes: { drillDone: { stdout: "string" }, drillFailed: {} },
    },
  },
});
export default organism("live-gym-organism", {
  cwd: WORK,
  sealedPaths: [SEALED],
  fastGate,
  review: {
    cwd: WORK,
    readOnlyFrom: [EVIDENCE],
    runnerCmd: [BUN, WORK + "/mock-review.ts"],
    verdictOptions: ["capability-gap", "noise"],
  },
  architect,
  examiner,
  childEnvelope: { caps: [drillWorker] },
  budget: { maxEras: 4, timeoutMs: 60_000, childTimeoutMs: 25_000, reserveMs: 500 },
});
`,
    ),
  ]);
}

async function setupOrganismE2eFixtures(home: string): Promise<OrganismFixturePaths> {
  const paths: OrganismFixturePaths = {
    workDir: `${home}/org-work`,
    sealedDir: `${home}/sealed-exam`,
    evidenceDir: `${home}/org-work/evidence`,
    proposalsDir: `${home}/org-work/proposals`,
    programTsPath: `${home}/org-work/organism.ts`,
    stateLogPath: `${home}/org-work/events.jsonl`,
  };
  await writePeerWorkers(paths);
  const branches = await writeProposalBranches(paths);
  await writeArchitectAndOrganism(paths, branches);
  return paths;
}

export type { OrganismFixturePaths } from "./_gym-organism-workers.ts";
export { setupOrganismE2eFixtures };
