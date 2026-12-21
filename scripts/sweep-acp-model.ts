#!/usr/bin/env bun
/**
 * Sweeps the `agy` session model's property (`apps/pipe/src/acp/acp-session-model.service.test.ts`) far past what one
 * check draws: the defects it has found show up about once in several hundred thousand orderings, which no check's run
 * count reaches. Run it before merging a change to the model or to the translator it drives (CONTRIBUTING.md):
 *
 *   bun run sweep:acp-model
 *
 * `ACP_SWEEP_SEEDS` fresh seeds (20 by default), each run for `ACP_SWEEP_RUNS` orderings (50,000 by default) through
 * the property itself (`ACP_MODEL_SEED`, `ACP_MODEL_RUNS`): about a minute a seed on the build box. Each seed prints a
 * line; a failing one prints what broke and the command that replays it. Exits 1 when any seed failed, 2 when the
 * environment names no positive count. It is not part of `bun run check`.
 */

import { workerCountOf } from "./host-sizing.ts";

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

/** Runs the property from `seed` for `runs` orderings; what it reported when it failed, or none when it held. */
async function sweepSeed(seed: number, runs: number): Promise<string | undefined> {
  // Do not reload the replay path from .env.test after removing it from the inherited environment.
  const command = [
    process.execPath,
    "test",
    "--no-env-file",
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
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const output = `${out}\n${err}`;
  if (code === EXIT_CLEAN) {
    // A filter that matched no test also exits zero. Require this seed and count on the passing property.
    const marker = `${PROPERTY_NAME} (ACP_MODEL_SEED=${seed}, ${runs} orderings)`;
    if (output.split("\n").some((line) => line.startsWith("(pass) ") && line.includes(marker))) {
      return undefined;
    }
    return `  no passing property reported for ${marker}`;
  }
  const reported = output
    .split("\n")
    .filter((line) => REPORTED.some((start) => line.trim().startsWith(start)));
  if (reported.length === 0) {
    return `  the property test exited ${code} without a report; run it with ACP_MODEL_SEED=${seed} to see why`;
  }
  return reported.map((line) => `  ${line.trim()}`).join("\n");
}

/** Sweeps `seed` and reports it, adding one to `failed` when it failed. */
async function sweepAndReport(seed: number, runs: number, failed: number): Promise<number> {
  const started = performance.now();
  const report = await sweepSeed(seed, runs);
  const seconds = ((performance.now() - started) / MS_PER_SECOND).toFixed(1);
  if (report === undefined) {
    console.log(`seed ${seed}: ${runs} orderings hold every invariant (${seconds} s)`);
    return failed;
  }
  console.log(`seed ${seed}: FAILED (${seconds} s)\n${report}`);
  return failed + 1;
}

async function main(): Promise<number> {
  const seeds = countOf("ACP_SWEEP_SEEDS", DEFAULT_SEEDS);
  const runs = countOf("ACP_SWEEP_RUNS", DEFAULT_RUNS);
  if (seeds === undefined || seeds > MAX_SEEDS || runs === undefined) {
    console.error(`ACP_SWEEP_SEEDS (max ${MAX_SEEDS}) and ACP_SWEEP_RUNS must be positive whole numbers`);
    return EXIT_USAGE;
  }
  // Each property has a process of its own. Workers share only the queue, never a failure counter.
  const drawn = new Set(crypto.getRandomValues(new Int32Array(seeds)));
  while (drawn.size < seeds) {
    const [seed = 0] = crypto.getRandomValues(new Int32Array(1));
    drawn.add(seed);
  }
  const waiting = drawn.values();
  const worker = async (failures: number): Promise<number> => {
    const next = waiting.next();
    if (next.done === true) {
      return failures;
    }
    return await worker(await sweepAndReport(next.value, runs, failures));
  };
  const cpus = Math.max(1, navigator.hardwareConcurrency);
  const width = Math.min(seeds, cpus, workerCountOf({ asked: undefined, cpus }));
  const results = await Promise.all(Array.from({ length: width }, () => worker(0)));
  const failed = results.reduce((sum, count) => sum + count, 0);
  console.log(`${seeds - failed} of ${seeds} seeds held at ${runs} orderings each`);
  if (failed > 0) {
    return EXIT_FAILED;
  }
  return EXIT_CLEAN;
}

process.exit(await main());
