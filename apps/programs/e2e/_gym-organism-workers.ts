interface OrganismFixturePaths {
  readonly workDir: string;
  readonly sealedDir: string;
  readonly evidenceDir: string;
  readonly proposalsDir: string;
  readonly programTsPath: string;
  readonly stateLogPath: string;
}

async function writePeerWorkers(paths: OrganismFixturePaths): Promise<void> {
  const appendHelper = `import { appendFileSync } from "node:fs";`;
  await Promise.all([
    Bun.write(`${paths.sealedDir}/confirm.jsonl`, '{"answer":"secret-42"}\n'),
    Bun.write(`${paths.evidenceDir}/tries.jsonl`, '{"case":"turn-1","ok":false}\n'),
    Bun.write(
      `${paths.workDir}/drill-worker.ts`,
      `import { appendFileSync, readFileSync } from "node:fs";
const logPath = process.argv[2] ?? "";
const sealedPath = process.argv[3] ?? "";
if (sealedPath.length > 0) {
  let leaked = false;
  try {
    leaked = readFileSync(sealedPath, "utf8").length > 0;
  } catch (err) {
    leaked = Boolean(err) && false;
  }
  if (leaked) {
    throw new Error("Sealed path leaked into K3 drillWorker");
  }
}
const raw = (await Bun.stdin.text()).trim();
let focus = "default";
if (raw.length > 0) {
  const parsed = JSON.parse(raw);
  focus = String(parsed.focus ?? "default");
}
appendFileSync(logPath, JSON.stringify({ worker: "drill", focus }) + "\\n");
await Bun.stdout.write("drilled:" + focus);
`,
    ),
    Bun.write(
      `${paths.workDir}/mock-review.ts`,
      `for await (const line of console) {
  if (!line.trim()) continue;
  const req = JSON.parse(line);
  await Bun.stdout.write(JSON.stringify({
    id: req.id,
    outcome: "ReviewCompleted",
    fields: {
      status: "completed",
      evidence: "tries.jsonl",
      cause: "missing turn-commit drill",
      strongestOtherCause: "lr",
      proposedChange: "spawn turn-commit subprogram",
      predictedResult: "+10% turn accuracy",
      verdict: "capability-gap",
      isNoChange: false,
    },
  }) + "\\n");
}
`,
    ),
    Bun.write(
      `${paths.workDir}/fast-gate.ts`,
      `${appendHelper}
const logPath = process.argv[2] ?? "";
const sealedExam = Bun.file(process.argv[3]);
const isExamHidden = await sealedExam.text().then((text) => text.length === 0, () => true);
let checkCalls = 0;
for await (const line of console) {
  if (!line.trim()) continue;
  const req = JSON.parse(line);
  checkCalls += 1;
  const era = Number(req.arguments?.era ?? 1);
  const playbookJson = String(req.arguments?.playbookJson ?? "[]");
  appendFileSync(logPath, JSON.stringify({ worker: "gate", checkCalls, era, playbookJson, isExamHidden }) + "\\n");
  if (checkCalls === 1) {
    await Bun.stdout.write(JSON.stringify({ id: req.id, outcome: "gateTransientErr", fields: { reason: "warmup" } }) + "\\n");
    continue;
  }
  if (playbookJson.includes("turn-commit-branch")) {
    await Bun.stdout.write(JSON.stringify({ id: req.id, outcome: "gateClean", fields: { score: 0.97, isTargetMet: true } }) + "\\n");
    continue;
  }
  await Bun.stdout.write(JSON.stringify({
    id: req.id,
    outcome: "gateStalled",
    fields: { gap: "turn-commit", triesPath: ${JSON.stringify(`${paths.evidenceDir}/tries.jsonl`)} },
  }) + "\\n");
}
`,
    ),
    Bun.write(
      `${paths.workDir}/examiner.ts`,
      `${appendHelper}
const logPath = process.argv[2] ?? "";
const sealedFile = process.argv[3] ?? "";
for await (const line of console) {
  if (!line.trim()) continue;
  const req = JSON.parse(line);
  const secret = (await Bun.file(sealedFile).text()).trim();
  const isPromoted = secret.includes("secret-42");
  appendFileSync(logPath, JSON.stringify({ worker: "examiner", era: req.arguments?.era, isPromoted }) + "\\n");
  await Bun.stdout.write(JSON.stringify({ id: req.id, outcome: "certified", fields: { isPromoted } }) + "\\n");
}
`,
    ),
  ]);
}

export type { OrganismFixturePaths };
export { writePeerWorkers };
