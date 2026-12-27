import { audit } from "./_review-audit.ts";
import { authorize, deliver, initializeTarget } from "./_review-promotion.ts";
import {
  git,
  head,
  independentlyValid,
  inspect,
  prepare,
  type Report,
  update,
} from "./_review-repository.ts";

interface Message {
  readonly id: string;
  readonly name: string;
  readonly subject: string;
  readonly arguments: {
    subject?: string;
    kind?: string;
    base?: string;
    destination?: string;
    contributor?: string;
  };
}

interface Reply {
  readonly outcome: string;
  readonly fields: Readonly<Record<string, string | number | boolean>>;
}

const [role, directory] = Bun.argv.slice(2);
if (!(directory && role)) {
  throw new Error("Missing review binding");
}

function remove(home: string, trial: string): void {
  const cleanup = Bun.spawnSync(["rm", "-rf", "--", trial], { cwd: home });
  if (cleanup.exitCode !== 0) {
    throw new Error(cleanup.stderr.toString());
  }
}

async function grade(home: string, trial: string, subject: string, kind: string | undefined): Promise<Reply> {
  const proof = Bun.file(`${trial}/.git/report.json`);
  const report: Report = await proof.json();
  const measured = independentlyValid(trial, subject);
  remove(home, trial);
  if (
    report.subject !== subject ||
    report.tree !== subject ||
    report.suite !== "routes@1" ||
    !report.isComplete
  ) {
    return { outcome: "Missing", fields: { reason: "Unverified input or coverage" } };
  }
  if ((kind !== "green" && kind !== "red") || (kind === "green") !== report.hasPassed) {
    return { outcome: "Missing", fields: { reason: "Invalid review" } };
  }
  return {
    outcome: "Verified",
    fields: {
      reward: Number(measured),
      evidence: subject,
      end: "terminated",
      cleaned: !(await proof.exists()),
    },
  };
}

const SCENARIO = /^(?:production|trial|parent)-[a-z-]+$/u;
function reportReply(report: Report): Reply {
  const {
    isComplete: complete,
    hasPassed: passed,
    isBaselineClean: baselineClean,
    hasCompleteContributors: completeContributors,
    isUnassisted: unassisted,
    ...fields
  } = report;
  return {
    outcome: "Report",
    fields: { ...fields, complete, passed, baselineClean, completeContributors, unassisted },
  };
}
async function respond(home: string, message: Message): Promise<Reply> {
  const { name, subject: scenario, arguments: input } = message;
  if (!SCENARIO.test(scenario)) {
    throw new Error("Unknown review case");
  }
  const repo = `${home}/${scenario}`;
  if (role === "writer" && name === "prepare") {
    if (scenario === "trial-series" && (await Bun.file(`${repo}/.git/HEAD`).exists())) {
      return { outcome: "Ready", fields: { base: head(repo) } };
    }
    const base = await prepare(home, repo);
    if (scenario.startsWith("parent-")) {
      initializeTarget(repo);
    }
    return { outcome: "Ready", fields: { base } };
  }
  if (
    role === "writer" &&
    name === "update" &&
    input.base !== undefined &&
    input.base !== "" &&
    input.destination !== undefined &&
    input.destination !== ""
  ) {
    const subject = await update(repo, input.base, input.destination);
    return {
      outcome: "Edited",
      fields: { subject, split: "train" },
    };
  }
  const { subject } = input;
  if (role === "audit" && subject !== undefined) {
    return await audit(repo, name, subject, input.contributor);
  }
  if (subject === undefined || subject === "" || head(repo) !== subject) {
    throw new Error("Foreign candidate");
  }
  return await evaluateCandidate(home, repo, message, subject);
}

async function evaluateCandidate(
  home: string,
  repo: string,
  message: Message,
  subject: string,
): Promise<Reply> {
  const { name, subject: scenario } = message;
  const { kind } = message.arguments;
  const trial = `${repo}.trial`;
  if (name === "inspect" && role === "production") {
    const report = await inspect(repo, subject, scenario);
    if (scenario.startsWith("parent-")) {
      await authorize(repo, report);
    }
    return reportReply(report);
  }
  if (name === "inspect" && role === "fixture") {
    git(home, "clone", "--no-local", "--quiet", "--", repo, trial);
    git(trial, "remote", "remove", "origin");
    await Bun.write(`${trial}/.git/proposal`, Bun.file(`${repo}/.git/proposal`));
    const report = await inspect(trial, subject, scenario);
    await Bun.write(`${trial}/.git/report.json`, JSON.stringify(report));
    return reportReply(report);
  }
  if (role === "publisher" && scenario.startsWith("parent-")) {
    return await deliver(repo, { name, subject, kind, hasRace: scenario === "parent-race" });
  }
  if (name === "grade" && role === "examiner") {
    return await grade(home, trial, subject, kind);
  }
  throw new Error("Unexpected review operation");
}

for await (const line of console) {
  const message: Message = JSON.parse(line);
  const reply = await respond(directory, message);
  await Bun.stdout.write(`${JSON.stringify({ id: message.id, ...reply })}\n`);
}
