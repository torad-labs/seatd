// What CI's test shards have to hold for a green `Check (…)` to mean the whole suite ran. Bun's `--shard=i/n` cuts the
// discovered test files into n ranges that together hold every file once, so the suite is covered only while the legs
// a platform runs are the whole of 1/n … n/n. The aggregators read `needs.<job>.result` over the matrix, which proves
// every leg it names ran and passed, and nothing proves the matrix names them all: a matrix shortened to 1/4, 2/4, 3/4
// leaves a quarter of the files unrun with both aggregators still green. This reads the workflow and refuses that.
// The one exception is by design: a pull request that reaches none of the command-ownership tests leaves them out
// (ci-ownership-tests.ts), and the push to main that follows runs them.
//
// Each platform is held on its own, because they do not share a count: the same files take about 1.9× as long on a
// hosted macOS runner, so macOS is cut into more shards than ubuntu. What has to hold is that every platform's own
// shards are complete, not that the two agree.
//
// The counts come from the matrix itself. Neither this nor the workflow says how many shards a platform should have: a
// second place to say the number would be a second place to forget.

import { legsOf, mappingOf, matrixOfJob, platformsOf, runsOnIsUnreadable } from "./ci-shards-matrix.ts";
import { wiringFindings } from "./ci-shards-wiring.ts";

/** A shard leg's `part`, as `i/n`. */
const SHARD = /^(?<index>\d+)\/(?<count>\d+)$/u;
/** How far a count may exceed the shards named before the count itself, not a missing shard, is what is wrong. */
const SPARE_SHARDS = 4;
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
  // Stringified rather than cast: `runs-on` is a label, a list of them, or a mapping of `group` and `labels`, and a
  // mapping cast to a string says only `[object Object]`, which would hide the `matrix.<key>` its labels read.
  const runsOn = JSON.stringify(mappingOf(jobs[job])["runs-on"] ?? "");
  const legs = legsOf(matrixOfJob(jobs[job]));
  if (runsOnIsUnreadable(runsOn, legs)) {
    // Rather than fall back to the keys the legs share, which cannot tell one platform's shards from another's when a
    // leg carries no `os`: an unreadable `runs-on` is said out loud, so a spelling this does not know fails the check
    // instead of passing an incomplete matrix.
    return [
      `the \`runs-on\` of \`${job}\` reads the matrix in a way this cannot follow (${runsOn}), so which platform ` +
        "each leg lands on is unknown and its shards cannot be held to 1/n … n/n",
    ];
  }
  for (const [platform, parts] of platformsOf(legs, runsOn)) {
    findings.push(...shardFindings(whereOf(job, platform), parts));
  }
  return [...findings, ...wiringFindings(jobs, job)];
}
