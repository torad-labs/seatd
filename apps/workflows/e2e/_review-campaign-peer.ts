import { authorize, deliver, initializeTarget } from "./_review-promotion.ts";
import { git, head, independentlyValid, inspect, prepare, type Report, update } from "./_review-repository.ts";

interface Message {
  readonly id: string;
  readonly name: string;
  readonly subject: string;
  readonly arguments: { subject?: string; kind?: string; base?: string; destination?: string };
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
  if (report.subject !== subject || report.tree !== subject || report.suite !== "routes@1" || !report.complete) {
    return { outcome: "Missing", fields: { reason: "Unverified input or coverage" } };
  }
  if ((kind !== "green" && kind !== "red") || (kind === "green") !== report.passed) {
    return { outcome: "Missing", fields: { reason: "Invalid review" } };
  }
  return {
    outcome: "Verified",
    fields: { reward: Number(measured), evidence: subject, end: "terminated", cleaned: !(await proof.exists()) },
  };
}

async function handle(home: string, message: Message): Promise<Reply> {
  const { name, subject: scenario, arguments: input } = message;
  if (!/^(?:production|trial|parent)-[a-z-]+$/u.test(scenario)) {
    throw new Error("Unknown review case");
  }
  const repo = `${home}/${scenario}`;
  const trial = `${repo}.trial`;
  if (role === "writer" && name === "prepare") {
    const base = await prepare(home, repo);
    if (scenario.startsWith("parent-")) {
      initializeTarget(repo);
    }
    return { outcome: "Ready", fields: { base } };
  }
  if (role === "writer" && name === "update" && input.base && input.destination) {
    const subject = await update(repo, input.base, input.destination);
    return { outcome: "Edited", fields: { subject, split: "train" } };
  }
  const { subject } = input;
  if (!subject || head(repo) !== subject) {
    throw new Error("Foreign candidate");
  }
  if (name === "inspect" && role === "production") {
    const report = await inspect(repo, subject, scenario);
    if (scenario.startsWith("parent-")) {
      await authorize(repo, report);
    }
    return { outcome: "Report", fields: { ...report } };
  }
  if (name === "inspect" && role === "fixture") {
    git(home, "clone", "--no-local", "--quiet", "--", repo, trial);
    git(trial, "remote", "remove", "origin");
    await Bun.write(`${trial}/.git/proposal`, Bun.file(`${repo}/.git/proposal`));
    const report = await inspect(trial, subject, scenario);
    await Bun.write(`${trial}/.git/report.json`, JSON.stringify(report));
    return { outcome: "Report", fields: { ...report } };
  }
  if (role === "publisher" && scenario.startsWith("parent-")) {
    return await deliver(repo, { name, subject, kind: input.kind, race: scenario === "parent-race" });
  }
  if (name === "grade" && role === "examiner") {
    return await grade(home, trial, subject, input.kind);
  }
  throw new Error("Unexpected review operation");
}

for await (const line of console) {
  const message: Message = JSON.parse(line);
  const reply = await handle(directory, message);
  await Bun.stdout.write(`${JSON.stringify({ id: message.id, ...reply })}\n`);
}
