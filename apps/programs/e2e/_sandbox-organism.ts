import { organism } from "@seatd/gym";
import { cap, on } from "@seatd/program";
import { expr } from "@seatd/program/expr";
import type { ProgramPlan, Source } from "@seatd/program/reactions";
import { probeSnippet, type SealedSandboxWorld, TIMEOUT_MS } from "./_sandbox-world.ts";

const CHILD_MS = 15_000;
const CLEAN_SCORE = 0.99;
async function buildAutoMaskedOrganismWithLoopAndBranch(
  world: SealedSandboxWorld,
  rootTokenPath: string,
): Promise<ProgramPlan> {
  const snippet = probeSnippet(world, rootTokenPath);
  const gatePath = `${world.workDir}/org-fast-gate.mjs`;
  const archPath = `${world.workDir}/org-architect.mjs`;
  const drillPath = `${world.workDir}/org-drill.mjs`;
  const examPath = `${world.workDir}/org-examiner.mjs`;

  const proposals = drillSources();
  await Promise.all([
    writeGateAndArchitect({ gatePath, archPath, snippet }, proposals),
    writeDrillAndExam({ drillPath, examPath, snippet }, world),
  ]);
  const { fastGate, architect } = gateBindings(world, { gatePath, archPath });
  const examiner = cap.program("examiner", {
    cmd: [process.execPath, examPath],
    cwd: world.workDir,
    io: "jsonl",
    actions: {
      certify: {
        input: { era: "number", child: "string" },
        outcomes: { certified: { isPromoted: "boolean" } },
      },
    },
  });
  const drillWorker = cap.program("drillWorker", {
    cmd: [process.execPath, drillPath],
    cwd: world.workDir,
    workspace: "isolated",
    io: "jsonl",
    actions: {
      runDrill: {
        input: { mode: "string" },
        outcomes: { drillDone: { gain: "number" }, drillFailed: {} },
      },
    },
  });

  return organism("auto-masked-organism", {
    cwd: world.workDir,
    sealedPaths: [world.sealedDir, world.sealedFilePath, world.inWorkSealedDir],
    fastGate,
    architect,
    examiner,
    childEnvelope: { caps: [drillWorker] },
    budget: { maxEras: 3, timeoutMs: TIMEOUT_MS, childTimeoutMs: CHILD_MS },
  }).plan;
}

function drillSources(): { childBranchSource: Source; loopSource: Source } {
  const childBranchSource: Source = {
    name: "branch-drill-child",
    limit: 2,
    timeoutMs: CHILD_MS,
    initial: {},
    reducers: [],
    rules: [
      on({ id: "run-slow", when: "program.started" }, ({ request }) =>
        request("drillWorker.runDrill", {}, { payload: { mode: expr.lit("branch") } }),
      ),
      on({ id: "ok", when: "drillDone" }, ({ stop }) => stop("success")),
      on({ id: "bad", when: "drillFailed" }, ({ stop }) => stop("failure")),
    ],
  };
  const loopSource: Source = {
    name: "fast-bg-loop",
    limit: 2,
    timeoutMs: CHILD_MS,
    initial: {},
    reducers: [],
    rules: [
      on({ id: "run-fast", when: "program.started" }, ({ request }) =>
        request("drillWorker.runDrill", {}, { payload: { mode: expr.lit("loop") } }),
      ),
      on({ id: "ok", when: "drillDone" }, ({ stop }) => stop("success")),
      on({ id: "bad", when: "drillFailed" }, ({ stop }) => stop("failure")),
    ],
  };
  return { childBranchSource, loopSource };
}
async function writeGateAndArchitect(
  { gatePath, archPath, snippet }: { gatePath: string; archPath: string; snippet: string },
  { childBranchSource, loopSource }: ReturnType<typeof drillSources>,
): Promise<void> {
  await Promise.all([
    Bun.write(
      gatePath,
      [
        snippet,
        "for await (const line of console) {",
        "  if (!line.trim()) continue;",
        "  const msg = JSON.parse(line);",
        "  const probed = await probeBoundaries();",
        "  if (!probed.isSealedBlocked || probed.networkHint !== 'live-http-ok') process.exit(1);",
        "  const era = Number(msg.arguments?.era ?? 1);",
        "  if (era === 1) {",
        "    process.stdout.write(JSON.stringify({ id: msg.id, outcome: 'gateStalled', fields: { gap: 'needs-branch', triesPath: process.cwd() } }) + '\\n');",
        "  } else {",
        `    process.stdout.write(JSON.stringify({ id: msg.id, outcome: 'gateClean', fields: { score: ${String(CLEAN_SCORE)}, isTargetMet: true } }) + '\\n');`,
        "  }",
        "}",
      ].join("\n"),
    ),
    Bun.write(
      archPath,
      [
        snippet,
        "for await (const line of console) {",
        "  if (!line.trim()) continue;",
        "  const msg = JSON.parse(line);",
        "  const probed = await probeBoundaries();",
        "  if (!probed.isSealedBlocked || probed.networkHint !== 'live-http-ok') process.exit(1);",
        "  process.stdout.write(JSON.stringify({",
        "    id: msg.id,",
        "    outcome: 'topologyProposed',",
        "    fields: {",
        `      childProposal: ${JSON.stringify(JSON.stringify(childBranchSource))},`,
        "      childBatch: '',",
        `      loopProposal: ${JSON.stringify(JSON.stringify(loopSource))},`,
        "      loopId: 'bg-loop-1',",
        "      candidateLabel: 'masked-branch-v1',",
        "    },",
        "  }) + '\\n');",
        "}",
      ].join("\n"),
    ),
  ]);
}
async function writeDrillAndExam(
  { drillPath, examPath, snippet }: { drillPath: string; examPath: string; snippet: string },
  world: SealedSandboxWorld,
): Promise<void> {
  await Promise.all([
    Bun.write(
      drillPath,
      [
        snippet,
        "for await (const line of console) {",
        "  if (!line.trim()) continue;",
        "  const msg = JSON.parse(line);",
        "  const probed = await probeBoundaries();",
        "  if (!probed.isSealedBlocked || probed.networkHint !== 'live-http-ok') process.exit(1);",
        "  const mode = String(msg.arguments?.mode ?? 'branch');",
        `  await fetch(${JSON.stringify(world.httpUrl)} + '/' + mode);`,
        "  process.stdout.write(JSON.stringify({ id: msg.id, outcome: 'drillDone', fields: { gain: 1 } }) + '\\n');",
        "}",
      ].join("\n"),
    ),
    Bun.write(
      examPath,
      [
        "for await (const line of console) {",
        "  if (!line.trim()) continue;",
        "  const msg = JSON.parse(line);",
        `  const answer = JSON.parse(await Bun.file(${JSON.stringify(world.sealedAnswerPath)}).text());`,
        "  const isPromoted = answer.secret === 'GOLDEN_ANSWER_42';",
        "  process.stdout.write(JSON.stringify({ id: msg.id, outcome: 'certified', fields: { isPromoted } }) + '\\n');",
        "}",
      ].join("\n"),
    ),
  ]);
}
function gateBindings(
  world: SealedSandboxWorld,
  { gatePath, archPath }: { gatePath: string; archPath: string },
): { fastGate: ReturnType<typeof cap.program>; architect: ReturnType<typeof cap.program> } {
  const fastGate = cap.program("fastGate", {
    cmd: [process.execPath, gatePath],
    cwd: world.workDir,
    io: "jsonl",
    actions: {
      check: {
        input: { era: "number", playbookJson: "string" },
        outcomes: {
          gateClean: { score: "number", isTargetMet: "boolean" },
          gateStalled: { gap: "string", triesPath: "string" },
        },
      },
    },
  });
  const architect = cap.program("architect", {
    cmd: [process.execPath, archPath],
    cwd: world.workDir,
    io: "jsonl",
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
  return { fastGate, architect };
}

export { buildAutoMaskedOrganismWithLoopAndBranch };
