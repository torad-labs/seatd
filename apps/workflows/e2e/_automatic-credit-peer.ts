import ts from "typescript";

interface Frame {
  id: string;
  name: string;
  arguments: { subject: string; contributor?: string; patch?: string };
}

const root = Bun.argv[2];
if (!root) throw new Error("Expected a private repository");
const repo = root + "/patches";

function git(...args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd: root,
    env: { HOME: root, PATH: Bun.env.PATH, GIT_CONFIG_NOSYSTEM: "1" },
  });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

// Only the fixture writes this repository. Keep each immutable tree, including the rejected patch.
async function apply(output: string | number | null) {
  await Bun.write(repo + "/output.json", JSON.stringify({ output }));
  await Bun.write(repo + "/candidate.ts", "export const output: number = " + JSON.stringify(output) + ";");
  git("-C", repo, "add", "--", "output.json", "candidate.ts");
  return git("-C", repo, "write-tree");
}

function read(tree: string, path: string) {
  if (!/^[a-f0-9]{40,64}$/u.test(tree)) throw new Error("Invalid tree");
  return git("-C", repo, "show", tree + ":" + path);
}

function output(tree: string): unknown {
  return JSON.parse(read(tree, "output.json")).output;
}

async function compile(tree: string, strictNullChecks: boolean) {
  const path = root + "/verify.ts";
  const bytes = read(tree, "candidate.ts");
  await Bun.write(path, bytes);
  const program = ts.createProgram([path], { noLib: true, types: [], strictNullChecks, noEmit: true });
  const file = program.getSourceFile(path);
  if (!file || file.text !== bytes || program.getSyntacticDiagnostics(file).length) {
    throw new Error("No complete source for this verification");
  }
  return program.getSemanticDiagnostics(file).length ? "TYPE_ERROR" : "OK";
}

function report(outcome: string, subject: string, suite: string, code: string) {
  return { outcome, fields: { subject, suite, code, split: "train" } };
}

async function serve({ name, arguments: input }: Frame) {
  const { subject, contributor, patch } = input;
  if (name === "open") {
    git("init", "--quiet", repo);
    const baseline = await apply(1);
    if ((await compile(baseline, true)) !== "OK") throw new Error("Broken baseline");
    return { outcome: "candidate.ready", fields: { baseline, patch: "text" } };
  }
  if (name === "edit") {
    if (!patch || output(subject) !== 1) throw new Error("Missing assignment or changed baseline");
    const candidates = new Map<string, string | number | null>([["text", "0"], ["empty", null], ["zero", 0]]);
    const candidate = candidates.get(patch);
    if (candidate === undefined) throw new Error("Unknown edit");
    const tree = await apply(candidate);
    const code = await compile(tree, false);
    const next = code === "TYPE_ERROR" ? "empty" : "zero";
    return {
      outcome: "build.finished",
      fields: { subject: tree, suite: "compile@1", code, split: "train", next, complete: candidate === 0, checked: false },
    };
  }
  if (name === "propose") {
    if (!patch) throw new Error("Missing repair proposal");
    return { outcome: "candidate.ready", fields: { baseline: subject, patch } };
  }
  if (name === "regression") {
    if (!contributor || typeof output(contributor) !== "number") throw new Error("Missing baseline");
    const regressed = typeof output(subject) !== "number";
    return report("regression.checked", subject, "repro@1", regressed ? "REPRODUCED" : "CLEAR");
  }
  if (name === "combine") {
    if (!contributor) throw new Error("Missing second tree");
    const paired = Number(output(contributor)) === Number(output(subject));
    const result = report("comparison.checked", subject, "pair@1", paired ? "MATCH" : "MISMATCH");
    return { ...result, fields: { ...result.fields, contributor } };
  }
  if (name === "recheck") {
    // A stricter independent compiler contradicts the initial claim for the same tree and suite.
    const result = report("build.finished", subject, "compile@1", await compile(subject, true));
    return { ...result, fields: { ...result.fields, next: "", complete: true, checked: true } };
  }
  if (name === "finish") {
    if (output(subject) !== 0) throw new Error("Not the corrected tree");
    return { outcome: "repair.complete", fields: { subject } };
  }
  throw new Error("Unknown operation");
}

for await (const line of console) {
  const frame: Frame = JSON.parse(line);
  await Bun.stdout.write(JSON.stringify({ id: frame.id, ...(await serve(frame)) }) + "\n");
}
