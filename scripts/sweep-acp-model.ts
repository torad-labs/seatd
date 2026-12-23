#!/usr/bin/env bun
/**
 * Sweeps the `agy` session model's property (`apps/pipe/src/acp/acp-session-model.service.test.ts`) far past what one
 * check draws: the defects it has found show up about once in several hundred thousand orderings, which no check's run
 * count reaches. Run it before merging a change to the model or to the translator it drives (CONTRIBUTING.md):
 *
 *   bun run sweep:acp-model
 *
 * `ACP_SWEEP_SEEDS` fresh seeds (20 by default), each run for `ACP_SWEEP_RUNS` orderings (50,000 by default) through
 * the property itself (`ACP_MODEL_SEED`, `ACP_MODEL_RUNS`). Stops remaining and in-flight seeds on the first failure
 * unless `ACP_SWEEP_KEEP_GOING=1` asks for a full survey. Exits 1 when any seed failed, 2 on invalid counts.
 */

import { TEMP_FOLDER } from "./environment.ts";
import { workerCountOf } from "./host-sizing.ts";
import { failedTests, reportedTests, skippedTests } from "./skipped-tests.ts";

const DEFAULT_SEEDS = 20;
const DEFAULT_RUNS = 50_000;
/** The largest batch of 32-bit seeds Web Crypto can fill in one draw (65,536 bytes). */
const MAX_SEEDS = 16_384;
const MS_PER_SECOND = 1000;
const EXIT_CLEAN: number = 0;
const EXIT_FAILED: number = 1;
const EXIT_USAGE: number = 2;
const PROPERTY_TEST = "apps/pipe/src/acp/acp-session-model.service.test.ts";
const PROPERTY_NAME = "every invariant holds";
const ROOT: string = new URL("..", import.meta.url).pathname;
/** How the lines of a failing run worth keeping begin: what broke, the shrunk sequence, and its replay command. */
const REPORTED: readonly string[] = ["Counterexample:", "Replay:", '+   "'];

interface ActiveSweep {
  readonly shouldKeepGoing: boolean;
  readonly children: Set<Bun.Subprocess>;
  hasFailed: boolean;
}

type SeedOutcome = "passed" | "failed" | "aborted";

interface SeedCounts {
  readonly passed: number;
  readonly failed: number;
}

/** The positive whole number `name` gives, its default when unset, or none when it gives anything else. */
function countOf(name: string, fallback: number): number | undefined {
  const text = Bun.env[name];
  if (text === undefined || text.trim() === "") {
    return fallback;
  }
  const count = Number(text);
  if (!Number.isSafeInteger(count) || count <= 0) {
    return undefined;
  }
  return count;
}

function abortActive(active: ActiveSweep): void {
  active.hasFailed = true;
  if (!active.shouldKeepGoing) {
    for (const child of active.children) {
      child.kill();
    }
  }
}

function failureLinesOf(output: string, code: number, seed: number): string {
  const reported = output
    .split("\n")
    .filter((line) => REPORTED.some((start) => line.trim().startsWith(start)));
  if (reported.length === 0) {
    return `  the property test exited ${code} without a report; run it with ACP_MODEL_SEED=${seed} to see why`;
  }
  return reported.map((line) => `  ${line.trim()}`).join("\n");
}

// Bun may hide passing names on the console in agent sessions. A zero exit alone
// also covers filters that ran nothing. JUnit lists filtered cases as skipped.
async function takeReport(path: string): Promise<string> {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    return "";
  }
  try {
    return await file.text();
  } finally {
    await file.delete();
  }
}

function hasPassed(report: string, marker: string): boolean {
  const matches = (entry: { readonly file: string; readonly name: string }): boolean =>
    entry.file === PROPERTY_TEST && entry.name.includes(marker);
  return (
    reportedTests(report).some(matches) &&
    !skippedTests(report).some(matches) &&
    failedTests(report).length === 0
  );
}

/** Runs the property from `seed` for `runs` orderings; returns what broke, `"aborted"`, or undefined when it held. */
async function sweepSeed(
  seed: number,
  runs: number,
  options: { readonly active: ActiveSweep },
): Promise<{ readonly kind: SeedOutcome; readonly report?: string }> {
  const { active } = options;
  if (active.hasFailed && !active.shouldKeepGoing) {
    return { kind: "aborted" };
  }
  // Do not reload the replay path from .env.test after removing it from the inherited environment.
  const reportPath = `${TEMP_FOLDER}/seatd-sweep-${crypto.randomUUID()}.xml`;
  const command = [
    process.execPath,
    "test",
    "--no-env-file",
    "--reporter=junit",
    `--reporter-outfile=${reportPath}`,
    PROPERTY_TEST,
    "--test-name-pattern",
    PROPERTY_NAME,
  ];
  const child = Bun.spawn(command, {
    cwd: ROOT,
    env: {
      // A replay path would run just a suffix of a failing seed, not a fresh sweep.
      ...Object.fromEntries(Object.entries(Bun.env).filter(([name]) => name !== "ACP_MODEL_PATH")),
      ...Object.fromEntries([
        ["NO_COLOR", "1"],
        ["ACP_MODEL_SEED", String(seed)],
        ["ACP_MODEL_RUNS", String(runs)],
      ]),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  active.children.add(child);
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  active.children.delete(child);
  const report = await takeReport(reportPath);
  if (code !== EXIT_CLEAN && active.hasFailed && !active.shouldKeepGoing) {
    return { kind: "aborted" };
  }
  const output = `${out}\n${err}`;
  if (code === EXIT_CLEAN) {
    const marker = `${PROPERTY_NAME} (ACP_MODEL_SEED=${seed}, ${runs} orderings)`;
    if (hasPassed(report, marker)) {
      return { kind: "passed" };
    }
    abortActive(active);
    return { kind: "failed", report: `  no passing property reported for ${marker}` };
  }
  abortActive(active);
  return { kind: "failed", report: failureLinesOf(output, code, seed) };
}

async function sweepAndReport(
  seed: number,
  runs: number,
  options: { readonly active: ActiveSweep },
): Promise<SeedOutcome> {
  const started = performance.now();
  const outcome = await sweepSeed(seed, runs, options);
  const seconds = ((performance.now() - started) / MS_PER_SECOND).toFixed(1);
  if (outcome.kind === "passed") {
    console.log(`seed ${seed}: ${runs} orderings hold every invariant (${seconds} s)`);
  } else if (outcome.kind === "failed") {
    console.log(`seed ${seed}: FAILED (${seconds} s)\n${outcome.report ?? ""}`);
  }
  return outcome.kind;
}

function drawDistinctSeeds(seeds: number): Set<number> {
  const drawn = new Set(crypto.getRandomValues(new Int32Array(seeds)));
  while (drawn.size < seeds) {
    const [seed = 0] = crypto.getRandomValues(new Int32Array(1));
    drawn.add(seed);
  }
  return drawn;
}

async function main(): Promise<number> {
  const seeds = countOf("ACP_SWEEP_SEEDS", DEFAULT_SEEDS);
  const runs = countOf("ACP_SWEEP_RUNS", DEFAULT_RUNS);
  if (seeds === undefined || seeds > MAX_SEEDS || runs === undefined) {
    console.error(`ACP_SWEEP_SEEDS (max ${MAX_SEEDS}) and ACP_SWEEP_RUNS must be positive whole numbers`);
    return EXIT_USAGE;
  }
  const active: ActiveSweep = {
    shouldKeepGoing: Bun.env.ACP_SWEEP_KEEP_GOING === "1",
    children: new Set(),
    hasFailed: false,
  };
  const waiting = drawDistinctSeeds(seeds).values();
  const worker = async (counts: SeedCounts): Promise<SeedCounts> => {
    if (active.hasFailed && !active.shouldKeepGoing) {
      return counts;
    }
    const next = waiting.next();
    if (next.done === true) {
      return counts;
    }
    const kind = await sweepAndReport(next.value, runs, { active });
    let { passed, failed } = counts;
    if (kind === "passed") {
      passed += 1;
    } else if (kind === "failed") {
      failed += 1;
    }
    return await worker({ passed, failed });
  };
  const cpus = Math.max(1, navigator.hardwareConcurrency);
  const width = Math.min(seeds, cpus, workerCountOf({ asked: undefined, cpus }));
  const results = await Promise.all(Array.from({ length: width }, () => worker({ passed: 0, failed: 0 })));
  const passed = results.reduce((sum, counts) => sum + counts.passed, 0);
  const failed = results.reduce((sum, counts) => sum + counts.failed, 0);
  console.log(`${passed} of ${seeds} seeds held at ${runs} orderings each`);
  if (failed > 0 || active.hasFailed || passed !== seeds) {
    return EXIT_FAILED;
  }
  return EXIT_CLEAN;
}

process.exit(await main());
