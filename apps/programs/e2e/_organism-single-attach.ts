import { organism } from "@seatd/gym";
import { type Binding, cap, on, program, reduce } from "@seatd/program";
import type { ProgramPlan } from "@seatd/program/reactions";

const PARENT_TIMEOUT_MS = 60_000;
const CHILD_TIMEOUT_MS = 25_000;
const RESERVE_MS = 400;
const MAX_ERAS = 2;

interface OrganismPeerScripts {
  readonly gateScript: string;
  readonly architectScript: string;
  readonly examinerScript: string;
  readonly drillScript: string;
  readonly childPlanJsonPath: string;
}

const GATE_SOURCE: string = [
  "for await (const line of console) {",
  "  if (!line.trim()) continue;",
  "  const req = JSON.parse(line);",
  "  const fields = { gap: 'era-' + String(req.arguments?.era ?? 1), triesPath: '' };",
  "  await Bun.stdout.write(JSON.stringify({ id: req.id, outcome: 'gateStalled', fields }) + '\\n');",
  "}",
].join("\n");

const EXAMINER_SOURCE: string = [
  "for await (const line of console) {",
  "  if (!line.trim()) continue;",
  "  const req = JSON.parse(line);",
  "  const args = req.arguments ?? {};",
  "  const isValid = args.checkpointPath === '/ckpt/era-2.pt' && args.valLoss === 0.125;",
  "  const fields = { isPromoted: isValid };",
  "  await Bun.stdout.write(JSON.stringify({ id: req.id, outcome: 'certified', fields }) + '\\n');",
  "}",
].join("\n");

const DRILL_SOURCE: string = [
  "for await (const line of console) {",
  "  if (!line.trim()) continue;",
  "  const req = JSON.parse(line);",
  "  if (req.arguments?.mode === 'crash') { process.exit(1); }",
  "  const fields = { checkpointPath: '/ckpt/era-2.pt', rawLoss: 0.125 };",
  "  await Bun.stdout.write(JSON.stringify({ id: req.id, outcome: 'drilled', fields }) + '\\n');",
  "}",
].join("\n");

function architectSourceFor(childPlanJsonPath: string): string {
  return [
    `const childPlanPath = ${JSON.stringify(childPlanJsonPath)};`,
    "for await (const line of console) {",
    "  if (!line.trim()) continue;",
    "  const req = JSON.parse(line);",
    "  const era = Number(req.arguments?.era ?? 1);",
    "  const childSource = await Bun.file(childPlanPath).json();",
    "  let mode = 'succeed';",
    "  if (era === 1) { mode = 'crash'; }",
    "  const proposal = JSON.stringify({ ...childSource, initial: { ...childSource.initial, mode } });",
    "  const fields = {",
    "    childProposal: proposal, childBatch: '', loopProposal: '', loopId: '',",
    "    candidateLabel: 'era-' + String(era) + '-single',",
    "  };",
    "  await Bun.stdout.write(JSON.stringify({ id: req.id, outcome: 'topologyProposed', fields }) + '\\n');",
    "}",
  ].join("\n");
}

async function writeSingleAttachOrganismPeers(home: string): Promise<OrganismPeerScripts> {
  const scripts: OrganismPeerScripts = {
    gateScript: `${home}/single-org-gate.js`,
    architectScript: `${home}/single-org-architect.js`,
    examinerScript: `${home}/single-org-examiner.js`,
    drillScript: `${home}/single-org-drill.js`,
    childPlanJsonPath: `${home}/single-org-child-plan.json`,
  };
  await Promise.all([
    Bun.write(scripts.gateScript, GATE_SOURCE),
    Bun.write(scripts.architectScript, architectSourceFor(scripts.childPlanJsonPath)),
    Bun.write(scripts.examinerScript, EXAMINER_SOURCE),
    Bun.write(scripts.drillScript, DRILL_SOURCE),
  ]);
  return scripts;
}

function buildOrganismRoleCaps(
  home: string,
  scripts: OrganismPeerScripts,
): {
  readonly fastGate: Binding;
  readonly architect: Binding;
  readonly examiner: Binding;
  readonly drillWorker: Binding;
} {
  const fastGate = cap.program("fastGate", {
    cmd: [process.execPath, scripts.gateScript],
    cwd: home,
    io: "jsonl",
    cleanupMs: RESERVE_MS,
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
    cmd: [process.execPath, scripts.architectScript],
    cwd: home,
    io: "jsonl",
    cleanupMs: RESERVE_MS,
    actions: {
      synthesize: {
        input: { era: "number", gap: "string", playbookJson: "string" },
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
    cmd: [process.execPath, scripts.examinerScript],
    cwd: home,
    io: "jsonl",
    cleanupMs: RESERVE_MS,
    actions: {
      certify: {
        input: { era: "number", child: "string", checkpointPath: "string", valLoss: "number" },
        outcomes: { certified: { isPromoted: "boolean" } },
      },
    },
  });
  const drillWorker = cap.program("drillWorker", {
    cmd: [process.execPath, scripts.drillScript],
    cwd: home,
    io: "jsonl",
    cleanupMs: RESERVE_MS,
    actions: {
      runDrill: {
        input: { mode: "string" },
        outcomes: { drilled: { checkpointPath: "string", rawLoss: "number" }, drillFailed: {} },
      },
    },
  });
  return { fastGate, architect, examiner, drillWorker };
}

async function writeSingleDrillChildSource(path: string, drillWorker: Binding): Promise<void> {
  const childSource = program({
    name: "single-drill-child",
    caps: [drillWorker],
    limit: 2,
    initial: { mode: "succeed", checkpointPath: "" },
    reducers: [reduce({ id: "save-ckpt", when: "drilled" }, { checkpointPath: "checkpointPath" })],
    rules: [
      on(
        { id: "start-drill", when: "program.started", reads: ["mode"], requests: ["drillWorker.runDrill"] },
        ({ request }) => request("drillWorker.runDrill", { mode: "mode" }),
      ),
      on({ id: "finish-drill", when: "drilled", stops: ["success"] }, ({ stop }) =>
        stop("success", { op: "object", fields: { valLoss: { op: "event", path: ["rawLoss"] } } }),
      ),
      on({ id: "err-drill", when: "drillFailed", stops: ["failure"] }, ({ stop }) => stop("failure")),
    ],
  });
  await Bun.write(path, JSON.stringify(childSource));
}

async function buildSingleAttachCrashAndReturnOrganism(home: string): Promise<ProgramPlan> {
  const scripts = await writeSingleAttachOrganismPeers(home);
  const roles = buildOrganismRoleCaps(home, scripts);
  await writeSingleDrillChildSource(scripts.childPlanJsonPath, roles.drillWorker);
  return organism("single-crash-and-return-org", {
    cwd: home,
    fastGate: roles.fastGate,
    architect: roles.architect,
    examiner: roles.examiner,
    childEnvelope: { caps: [roles.drillWorker] },
    branchOutcomeShape: { checkpointPath: "string", valLoss: "number" },
    budget: {
      maxEras: MAX_ERAS,
      timeoutMs: PARENT_TIMEOUT_MS,
      childTimeoutMs: CHILD_TIMEOUT_MS,
      reserveMs: RESERVE_MS,
    },
  }).plan;
}

export { buildSingleAttachCrashAndReturnOrganism };
