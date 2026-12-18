// What CI's test shards have to hold for a green `Check (…)` to mean the whole suite ran. Bun's `--shard=i/n` cuts the
// discovered test files into n ranges that together hold every file once, so the suite is covered only while the legs
// a platform runs are the whole of 1/n … n/n. The aggregators read `needs.<job>.result` over the matrix, which proves
// every leg it names ran and passed, and nothing proves the matrix names them all: a matrix shortened to 1/4, 2/4, 3/4
// leaves a quarter of the files unrun with both aggregators still green. This reads the workflow and refuses that.
//
// Each platform is held on its own, because they do not share a count: the same files take about 1.9× as long on a
// hosted macOS runner, so macOS is cut into more shards than ubuntu. What has to hold is that every platform's own
// shards are complete, not that the two agree.
//
// The counts come from the matrix itself. Neither this nor the workflow says how many shards a platform should have: a
// second place to say the number would be a second place to forget.

import { legsOf, mappingOf, matrixOfJob, namesOf, platformsOf, sequenceOf } from "./ci-shards-matrix.ts";

/** A shard leg's `part`, as `i/n`. */
const SHARD = /^(?<index>\d+)\/(?<count>\d+)$/u;
/** Whitespace between a command's words. */
const SPACES = /\s+/u;
/** How far a count may exceed the shards named before the count itself, not a missing shard, is what is wrong. */
const SPARE_SHARDS = 4;
/** A shard spelled out in a workflow's text, wherever it sits. */
const SPELLED_SHARD = /\d+\/\d+/u;
/** Every shard spelled out in one piece of text. */
const SPELLED_SHARDS = /\d+\/\d+/gu;
/** What a `bun test` is given for its `--shard=`. */
const SHARD_ARGUMENT = /--shard=(?<argument>\S+)/u;
/** The quotes a workflow may put around that argument. */
const ARGUMENT_QUOTES = /["']/gu;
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

/** Every shard `i/n` among `parts`. A part of any other shape, `static` among them, is none of this rule's business. */
function shardsOf(parts: readonly string[]): readonly {
  readonly part: string;
  readonly index: number;
  readonly count: number;
}[] {
  const shards: { part: string; index: number; count: number }[] = [];
  for (const part of parts) {
    const found = SHARD.exec(part);
    if (found?.groups !== undefined) {
      shards.push({ part, index: Number(found.groups.index), count: Number(found.groups.count) });
    }
  }
  return shards;
}

/** What is wrong with the shards one platform runs, named by `where`, as lines to print. */
function shardFindings(where: string, parts: readonly string[]): string[] {
  const shards = shardsOf(parts);
  if (shards.length === 0) {
    return [`${where} runs no test shard: every test file would go unrun there`];
  }
  const counts = [...new Set(shards.map((shard) => shard.count))];
  const named = shards.map((shard) => shard.part).join(", ");
  if (counts.length > 1) {
    return [
      `${where} cuts the suite into ${counts.join(" and ")} at once (${named}): one platform's shards share a ` +
        "denominator, or the files of the odd one out are run twice or not at all",
    ];
  }
  const [count = 0] = counts;
  const findings: string[] = [];
  const outside = shards.filter((shard) => shard.index < 1 || shard.index > count);
  if (outside.length > 0) {
    findings.push(
      `${where} names ${outside.map((shard) => shard.part).join(", ")}, which is no shard of ${count}: ` +
        `Bun takes only 1/${count} to ${count}/${count}`,
    );
  }
  if (count > shards.length + SPARE_SHARDS) {
    findings.push(
      `${where} cuts the suite into ${count} but runs ${shards.length} shard(s): far more of the suite would go ` +
        "unrun than is run, so the count itself looks wrong",
    );
    return findings;
  }
  const inside = shards.filter((shard) => shard.index >= 1 && shard.index <= count);
  const indexes = inside.map((shard) => shard.index).sort((left, right) => left - right);
  const missing = Array.from({ length: count }, (_, at) => at + 1).filter(
    (index) => !indexes.includes(index),
  );
  if (missing.length > 0) {
    const them = missing.map((index) => `${index}/${count}`).join(", ");
    findings.push(
      `${where} cuts the suite into ${count} and runs ${inside.length} of them: ${them} not run, so those files ` +
        "pass nowhere while the aggregators stay green",
    );
  }
  const twice = indexes.filter((index, at) => indexes.indexOf(index) !== at);
  if (twice.length > 0) {
    findings.push(`${where} names ${twice.map((index) => `${index}/${count}`).join(", ")} more than once`);
  }
  return findings;
}

/** How to name the platform a group of legs belongs to, in a finding. */
function whereOf(job: string, platform: string): string {
  if (platform === "") {
    return `\`${job}\``;
  }
  return `\`${job}\` on ${platform}`;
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

/** Why `error` stopped the read, in a line. */
function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/** Everything wrong with the workflow's test shards, as lines to print. Empty while the suite is covered. */
export function ciShardFindings(yaml: string): string[] {
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(yaml);
  } catch (error) {
    return [`the workflow is not readable as YAML: ${describeError(error)}`];
  }
  const jobs = mappingOf(mappingOf(parsed).jobs);
  const sharded = Object.keys(jobs).filter((name) =>
    legsOf(matrixOfJob(jobs[name])).some((leg) => leg.part !== undefined),
  );
  if (sharded.length === 0) {
    return ["no job has a `part` matrix, so there is nothing to hold: has the workflow been rewritten?"];
  }
  if (sharded.length > 1) {
    return [`${sharded.length} jobs have a \`part\` matrix (${sharded.join(", ")}): this reads one`];
  }
  const [job = ""] = sharded;
  const findings: string[] = [];
  for (const [platform, parts] of platformsOf(legsOf(matrixOfJob(jobs[job])))) {
    findings.push(...shardFindings(whereOf(job, platform), parts));
  }
  return [...findings, ...wiringFindings(jobs, job)];
}
