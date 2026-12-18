// How a sharded job wires each leg's part through to Bun, and how the jobs that read the matrix's result are wired to
// it. Shard coverage is ci-shards.ts; this is everything between a complete matrix and a leg that really ran the
// shard it was given. What it reads is the workflow's text, so it proves the wiring is written correctly, never that
// a leg ran: a step skipped by a condition, or a script that exits before `bun test`, leaves its leg green either
// way. See CONTRIBUTING.md.

import { mappingOf, namesOf, sequenceOf } from "./ci-shards-matrix.ts";

/** Whitespace between a command's words. */
const SPACES = /\s+/u;
/** A shard spelled out in a workflow's text, wherever it sits. */
const SPELLED_SHARD = /\d+\/\d+/u;
/** Every shard spelled out in one piece of text. */
const SPELLED_SHARDS = /\d+\/\d+/gu;
/** What a `bun test` is given for its `--shard=`. */
const SHARD_ARGUMENT = /--shard=(?<argument>\S+)/u;
/** The quotes a workflow may put around that argument. */
const ARGUMENT_QUOTES = /["']/gu;
/** The name a `$VAR` or `${VAR}` argument reads. */
const VARIABLE_READ = /^\$\{?(?<name>[A-Za-z_]\w*)\}?$/u;

/** A job's steps, each as a mapping. */
function stepsOfJob(job: unknown): readonly Readonly<Record<string, unknown>>[] {
  return sequenceOf(mappingOf(job).steps).map(mappingOf);
}

/** Whether a step's `run`, its `if`, or any of its variables mentions `text`. */
function stepMentions(step: Readonly<Record<string, unknown>>, text: string): boolean {
  const inRun = String(step.run ?? "").includes(text);
  const inCondition = String(step.if ?? "").includes(text);
  const inEnvironment = Object.values(mappingOf(step.env)).some((value) => String(value).includes(text));
  return inRun || inCondition || inEnvironment;
}

/** Whether a job mentions `text` anywhere a step of it could read: its own `if` and variables, or any step. */
function jobMentions(job: unknown, text: string): boolean {
  const fields = mappingOf(job);
  const inCondition = String(fields.if ?? "").includes(text);
  const inEnvironment = Object.values(mappingOf(fields.env)).some((value) => String(value).includes(text));
  return inCondition || inEnvironment || stepsOfJob(job).some((step) => stepMentions(step, text));
}

/**
 * The arguments of a `bun test` command that are neither flags nor the words of the command, which narrow the run to
 * the paths they name. A shard of a narrowed suite holds a share of those paths, not of the suite.
 */
function pathArgumentsOf(run: string): readonly string[] {
  const line = run.split("\n").find((text) => text.includes("bun test"));
  if (line === undefined) {
    return [];
  }
  const words = line
    .slice(line.indexOf("bun test") + "bun test".length)
    .split(SPACES)
    .filter(Boolean);
  const paths: string[] = [];
  for (const word of words) {
    const continues = word === "\\" || word.startsWith("-") || word.startsWith("|") || word.startsWith("$(");
    if (!(continues || word.includes("="))) {
      paths.push(word);
    }
  }
  return paths;
}

/** What `--shard=` is given, as the workflow wrote it: `"$SHARD"`, `${{ matrix.part }}`, or a shard spelled out. */
function shardArgumentOf(run: string): string {
  const [, argument = ""] = SHARD_ARGUMENT.exec(run) ?? [];
  return argument.replaceAll(ARGUMENT_QUOTES, "");
}

/** A step of a sharded job, as this rule reads one. */
type Step = Readonly<Record<string, unknown>>;

/**
 * What is wrong with how the leg's part reaches Bun: a `--shard=` given a shard of its own rather than the part, so
 * every leg runs that same one and the rest of the suite runs nowhere.
 */
function shardArgumentFindings(shardSteps: readonly Step[], job: string): string[] {
  const findings: string[] = [];
  if (!shardSteps.some((step) => stepMentions(step, "matrix.part"))) {
    findings.push(
      `no step of \`${job}\` passes its \`matrix.part\` to \`bun test --shard\`: the parts held here would not be ` +
        "the shards Bun cuts",
    );
  }
  for (const step of shardSteps) {
    const argument = shardArgumentOf(String(step.run ?? ""));
    if (SPELLED_SHARD.test(argument)) {
      findings.push(
        `a \`bun test\` of \`${job}\` is given \`--shard=${argument}\` outright: every leg would run that one ` +
          "shard and the rest of the suite would run nowhere",
      );
    }
  }
  return findings;
}

/** How a finding names what `--shard=` was given. */
function describeArgument(argument: string): string {
  if (argument === "") {
    return "nothing";
  }
  return `\`${argument}\``;
}

/** The name a `$VAR`, `${VAR}` or `"$VAR"` argument reads, or "" where the argument is no variable at all. */
function variableRead(argument: string): string {
  const [, name = ""] = VARIABLE_READ.exec(argument) ?? [];
  return name;
}

/**
 * What is wrong with where the `--shard=` argument comes from: it has to be the leg's own part, written as the
 * expression or taken from a variable this step or its job sets from it. A step that mentions `matrix.part` in some
 * other variable while `--shard=` reads one set to a shard of its own would otherwise pass, and every leg would run
 * that same shard.
 */
function shardSourceFindings(
  jobs: Readonly<Record<string, unknown>>,
  job: string,
  shardSteps: readonly Step[],
): string[] {
  const findings: string[] = [];
  const jobEnvironment = mappingOf(mappingOf(jobs[job]).env);
  for (const step of shardSteps) {
    const argument = shardArgumentOf(String(step.run ?? ""));
    const environment = { ...jobEnvironment, ...mappingOf(step.env) };
    const value = String(environment[variableRead(argument)] ?? "");
    const fromThePart = argument.includes("matrix.part") || value.includes("matrix.part");
    if (!fromThePart) {
      findings.push(
        `the \`--shard=\` of \`${job}\` reads ${describeArgument(argument)}, which is not the leg's own ` +
          "`matrix.part`: the legs held here would not be the shards Bun cuts",
      );
    }
  }
  return findings;
}

/**
 * The two ways a leg stays green over files it never ran: a shard named in a step's `if`, since a step that does not
 * run leaves its leg green, and `continue-on-error`, which has a failing leg read as a passing one.
 */
function excusedLegFindings(
  jobs: Readonly<Record<string, unknown>>,
  job: string,
  steps: readonly Step[],
): string[] {
  const findings: string[] = [];
  for (const step of steps) {
    const named = String(step.if ?? "").match(SPELLED_SHARDS) ?? [];
    if (named.length > 0) {
      findings.push(
        `a step of \`${job}\` names ${named.join(", ")} in its \`if\`: a step that does not run leaves its leg ` +
          "green, so that shard's files would pass nowhere",
      );
    }
  }
  const excused = [
    mappingOf(jobs[job])["continue-on-error"],
    ...steps.map((step) => step["continue-on-error"]),
  ];
  if (excused.some((value) => value !== undefined)) {
    findings.push(
      `\`${job}\` carries \`continue-on-error\`: a leg that fails would still read as one that passed, and the ` +
        "aggregators would stay green over files that did not pass",
    );
  }
  return findings;
}

/** What is wrong with how a part reaches Bun, and with the jobs that read the matrix's result. */
function wiringFindings(jobs: Readonly<Record<string, unknown>>, job: string): string[] {
  const steps = stepsOfJob(jobs[job]);
  const shardSteps = steps.filter((step) => String(step.run ?? "").includes("--shard="));
  const findings: string[] = [
    ...shardArgumentFindings(shardSteps, job),
    ...shardSourceFindings(jobs, job, shardSteps),
    ...excusedLegFindings(jobs, job, steps),
  ];
  for (const step of shardSteps) {
    const paths = pathArgumentsOf(String(step.run ?? ""));
    if (paths.length > 0) {
      findings.push(
        `a sharded \`bun test\` of \`${job}\` names ${paths.join(", ")}: a shard of those paths is not a shard of ` +
          "the suite, so the files outside them run nowhere",
      );
    }
  }
  const readers = Object.entries(jobs).filter(
    ([name, other]) => name !== job && namesOf(mappingOf(other).needs).includes(job),
  );
  if (readers.length === 0) {
    findings.push(`no job needs \`${job}\`, so nothing reads whether its jobs passed`);
    return findings;
  }
  for (const [name, reader] of readers) {
    const readsResult =
      jobMentions(reader, `needs.${job}.result`) || jobMentions(reader, `needs.${job}.outputs`);
    if (!readsResult) {
      findings.push(`\`${name}\` needs \`${job}\` but no step of it reads \`needs.${job}.result\``);
    }
  }
  return findings;
}

export { wiringFindings };
