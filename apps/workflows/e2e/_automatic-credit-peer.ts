const TREE = /^[a-f0-9]{40,64}$/u;
const ASSIGNMENT_ERROR = /verify\.ts\(1,14\): error TS2322:/u;
const workspace: string = Bun.fileURLToPath(new URL("../../../", import.meta.url));

interface Reply {
  outcome: string;
  fields: Record<string, string | boolean>;
}

interface Frame {
  id: string;
  name: string;
  arguments: { subject: string; contributor?: string; patch?: string };
}

function privateRoot(): string {
  const [, , directory] = Bun.argv;
  if (!directory) {
    throw new Error("Expected a private repository");
  }
  return directory;
}

const root: string = privateRoot();
const repo: string = `${root}/patches`;

function git(...args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd: root,
    env: Object.fromEntries([
      ["HOME", root],
      ["PATH", Bun.env.PATH],
      ["GIT_CONFIG_NOSYSTEM", "1"],
    ]),
  });
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.toString());
  }
  return result.stdout.toString().trim();
}

// Only the fixture writes this repository. Keep each immutable tree, including the rejected patch.
async function apply(value: string | number | null): Promise<string> {
  await Bun.write(`${repo}/output.json`, JSON.stringify({ output: value }));
  await Bun.write(`${repo}/candidate.ts`, `export const output: number = ${JSON.stringify(value)};`);
  git("-C", repo, "add", "--", "output.json", "candidate.ts");
  return git("-C", repo, "write-tree");
}

function read(tree: string, path: string): string {
  if (!TREE.test(tree)) {
    throw new Error("Invalid tree");
  }
  return git("-C", repo, "show", `${tree}:${path}`);
}

function output(tree: string): unknown {
  return JSON.parse(read(tree, "output.json")).output;
}

async function compile(tree: string, isStrict: boolean): Promise<"OK" | "TYPE_ERROR"> {
  const path = `${root}/verify.ts`;
  await Bun.write(path, read(tree, "candidate.ts"));
  // Use the workspace compiler. Only the candidate assignment can be evidence of a failed build.
  const result = Bun.spawnSync(
    [
      process.execPath,
      "--bun",
      "x",
      "--no-install",
      "tsc",
      "--ignoreConfig",
      "--noEmit",
      "--pretty",
      "false",
      "--lib",
      "es5",
      "--typeRoots",
      repo,
      "--strictNullChecks",
      String(isStrict),
      path,
    ],
    { cwd: workspace },
  );
  if (result.exitCode === 0) {
    return "OK";
  }
  const diagnostics = result.stdout.toString().trim();
  if (ASSIGNMENT_ERROR.test(diagnostics) && !diagnostics.includes("\n")) {
    return "TYPE_ERROR";
  }
  throw new Error(`Unexpected compiler failure: ${diagnostics} ${result.stderr.toString()}`);
}

const proposals = new Map<string, { proposed: string; baseline: string }>();

function evidence(subject: string): Reply["fields"] {
  const proposal = proposals.get(subject);
  if (!proposal) {
    throw new Error("No applied proposal for this tree");
  }
  const applied = git("-C", repo, "rev-parse", `${subject}:candidate.ts`);
  const changed = git("-C", repo, "diff", "--name-only", proposal.baseline, subject);
  return {
    proposed: proposal.proposed,
    applied,
    baselineClean: output(proposal.baseline) === 1,
    completeContributors: changed === "candidate.ts\noutput.json",
    unassisted: applied === proposal.proposed,
    servedCheckpoint: "draft-v1",
  };
}

function report(outcome: string, subject: string, { suite, code }: { suite: string; code: string }): Reply {
  return { outcome, fields: { subject, suite, code, split: "train", ...evidence(subject) } };
}

async function editTree({ subject, patch }: Frame["arguments"]): Promise<Reply> {
  if (!patch || output(subject) !== 1) {
    throw new Error("Missing assignment or changed baseline");
  }
  const candidates = new Map<string, string | number | null>([
    ["text", "0"],
    ["empty", null],
    ["zero", 0],
  ]);
  const candidate = candidates.get(patch);
  if (candidate === undefined) {
    throw new Error("Unknown edit");
  }
  const proposedBytes = `export const output: number = ${JSON.stringify(candidate)};`;
  const proposalFile = `${root}/proposal.ts`;
  await Bun.write(proposalFile, proposedBytes);
  const proposed = git("-C", repo, "hash-object", proposalFile);
  const tree = await apply(candidate);
  proposals.set(tree, { proposed, baseline: subject });
  const code = await compile(tree, false);
  let next = "zero";
  if (code === "TYPE_ERROR") {
    next = "empty";
  }
  return {
    outcome: "build.finished",
    fields: {
      subject: tree,
      ...evidence(tree),
      suite: "compile@1",
      code,
      split: "train",
      next,
      complete: candidate === 0,
      checked: false,
    },
  };
}

function compare(name: string, { subject, contributor }: Frame["arguments"]): Reply {
  if (!contributor) {
    throw new Error("Missing second tree");
  }
  if (name === "regression") {
    if (typeof output(contributor) !== "number") {
      throw new Error("Missing baseline");
    }
    let code = "CLEAR";
    if (typeof output(subject) !== "number") {
      code = "REPRODUCED";
    }
    return report("regression.checked", subject, { suite: "repro@1", code });
  }
  let code = "MISMATCH";
  if (Number(output(contributor)) === Number(output(subject))) {
    code = "MATCH";
  }
  const result = report("comparison.checked", subject, { suite: "pair@1", code });
  return { ...result, fields: { ...result.fields, contributor } };
}

async function serve({ name, arguments: input }: Frame): Promise<Reply> {
  const { subject, patch } = input;
  switch (name) {
    case "open": {
      git("init", "--quiet", repo);
      const baseline = await apply(1);
      if ((await compile(baseline, true)) !== "OK") {
        throw new Error("Broken baseline");
      }
      return { outcome: "candidate.ready", fields: { baseline, patch: "text" } };
    }
    case "edit":
      return await editTree(input);
    case "propose":
      if (patch === undefined || patch === "") {
        throw new Error("Missing repair proposal");
      }
      return { outcome: "candidate.ready", fields: { baseline: subject, patch } };
    case "regression":
    case "combine":
      return compare(name, input);
    case "recheck": {
      // A stricter independent compiler contradicts the initial claim for the same tree and suite.
      const result = report("build.finished", subject, {
        suite: "compile@1",
        code: await compile(subject, true),
      });
      return { ...result, fields: { ...result.fields, next: "", complete: true, checked: true } };
    }
    case "finish":
      if (output(subject) !== 0) {
        throw new Error("Not the corrected tree");
      }
      return { outcome: "repair.complete", fields: { subject } };
    default:
      throw new Error("Unknown operation");
  }
}

for await (const line of console) {
  const frame: Frame = JSON.parse(line);
  await Bun.stdout.write(`${JSON.stringify({ id: frame.id, ...(await serve(frame)) })}\n`);
}

export {};
