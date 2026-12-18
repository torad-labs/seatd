// What CI's test shards have to hold for a green `Check (…)` to mean the whole suite ran. Bun's `--shard=i/n` cuts the
// discovered test files into n ranges that together hold every file once, so the suite is covered only while the jobs
// the workflow's matrix names are the whole of 1/n … n/n. The aggregators read `needs.<job>.result` over the matrix,
// which proves every job it names ran and passed, and nothing proves the matrix names them all: a matrix shortened to
// 1/4, 2/4, 3/4 leaves a quarter of the files unrun with both aggregators still green. This reads the workflow and
// refuses that.
//
// The count comes from the matrix itself. Neither this nor the workflow says how many shards there should be: a second
// place to say four would be a second place to forget.

/** A shard job's `part`, as `i/n`. */
const SHARD = /^(?<index>\d+)\/(?<count>\d+)$/u;

/** `value` as a mapping, or an empty one: YAML the workflow's shape does not fit is reported, never read. */
function mappingOf(value: unknown): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }
  return Object.fromEntries(Object.entries(value));
}

/** `value` as a sequence, or an empty one. */
function sequenceOf(value: unknown): readonly unknown[] {
  if (Array.isArray(value)) {
    return value;
  }
  return [];
}

/** The strings in `value`, whether the workflow wrote one name or a list of them. */
function namesOf(value: unknown): readonly string[] {
  if (Array.isArray(value)) {
    return value.map(String);
  }
  if (value === undefined) {
    return [];
  }
  return [String(value)];
}

/** The `part` values of a job's matrix, empty when it has no such matrix. */
function partsOfJob(job: unknown): readonly string[] {
  const matrix = mappingOf(mappingOf(mappingOf(job).strategy).matrix);
  return sequenceOf(matrix.part).map(String);
}

/** A job's steps, each as a mapping. */
function stepsOfJob(job: unknown): readonly Readonly<Record<string, unknown>>[] {
  return sequenceOf(mappingOf(job).steps).map(mappingOf);
}

/** Whether a step's `run`, or any of its variables, mentions `text`. */
function stepMentions(step: Readonly<Record<string, unknown>>, text: string): boolean {
  const inRun = String(step.run ?? "").includes(text);
  const inEnvironment = Object.values(mappingOf(step.env)).some((value) => String(value).includes(text));
  return inRun || inEnvironment;
}

/** Every shard `i/n` the parts name, and the parts that are not shards at all. */
function shardsOf(parts: readonly string[]): {
  readonly shards: readonly { readonly part: string; readonly index: number; readonly count: number }[];
  readonly others: readonly string[];
} {
  const shards: { part: string; index: number; count: number }[] = [];
  const others: string[] = [];
  for (const part of parts) {
    const found = SHARD.exec(part);
    if (found?.groups === undefined) {
      others.push(part);
    } else {
      shards.push({ part, index: Number(found.groups.index), count: Number(found.groups.count) });
    }
  }
  return { shards, others };
}

/** What is wrong with the shards `parts` names, under the job's name, as lines to print. */
function shardFindings(job: string, parts: readonly string[]): string[] {
  const { shards, others } = shardsOf(parts);
  if (shards.length === 0) {
    return [`\`${job}\` names no test shard: every test file would go unrun`];
  }
  const counts = [...new Set(shards.map((shard) => shard.count))];
  const named = shards.map((shard) => shard.part).join(", ");
  if (counts.length > 1) {
    return [
      `\`${job}\` cuts the suite into ${counts.join(" and ")} at once (${named}): a run's shards share one ` +
        "denominator, or the files of the odd one out are run twice or not at all",
    ];
  }
  const [count = 0] = counts;
  const indexes = shards.map((shard) => shard.index).sort((left, right) => left - right);
  const missing = Array.from({ length: count }, (_, at) => at + 1).filter(
    (index) => !indexes.includes(index),
  );
  const findings: string[] = [];
  if (missing.length > 0) {
    const them = missing.map((index) => `${index}/${count}`).join(", ");
    findings.push(
      `\`${job}\` cuts the suite into ${count} and runs ${shards.length} of them: ${them} not run, so those files ` +
        "pass nowhere while the aggregators stay green",
    );
  }
  const twice = indexes.filter((index, at) => indexes.indexOf(index) !== at);
  if (twice.length > 0) {
    findings.push(`\`${job}\` names ${twice.map((index) => `${index}/${count}`).join(", ")} more than once`);
  }
  if (others.length === 0) {
    findings.push(`\`${job}\` names only shards: the static checks have no part of their own`);
  }
  return findings;
}

/** What is wrong with how a part reaches Bun, and with the jobs that read the matrix's result. */
function wiringFindings(jobs: Readonly<Record<string, unknown>>, job: string): string[] {
  const findings: string[] = [];
  const passesPart = stepsOfJob(jobs[job]).some(
    (step) => String(step.run ?? "").includes("--shard=") && stepMentions(step, "matrix.part"),
  );
  if (!passesPart) {
    findings.push(
      `no step of \`${job}\` passes its \`matrix.part\` to \`bun test --shard\`: the parts held here would not be ` +
        "the shards Bun cuts",
    );
  }
  const readers = Object.entries(jobs).filter(
    ([name, other]) => name !== job && namesOf(mappingOf(other).needs).includes(job),
  );
  if (readers.length === 0) {
    findings.push(`no job needs \`${job}\`, so nothing reads whether its jobs passed`);
    return findings;
  }
  for (const [name, reader] of readers) {
    const readsResult = stepsOfJob(reader).some((step) => stepMentions(step, `needs.${job}.result`));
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
  const sharded = Object.keys(jobs).filter((name) => partsOfJob(jobs[name]).length > 0);
  if (sharded.length === 0) {
    return ["no job has a `part` matrix, so there is nothing to hold: has the workflow been rewritten?"];
  }
  if (sharded.length > 1) {
    return [`${sharded.length} jobs have a \`part\` matrix (${sharded.join(", ")}): this reads one`];
  }
  const [job = ""] = sharded;
  return [...shardFindings(job, partsOfJob(jobs[job])), ...wiringFindings(jobs, job)];
}
