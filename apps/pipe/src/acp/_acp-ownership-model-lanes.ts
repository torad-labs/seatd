import { expect, test } from "bun:test";
import fc from "fast-check";
import type { Killer } from "./_acp-owned-processes.ts";
import { isAccepted, nameOf, type Violation } from "./_acp-ownership-accepted.ts";
import { modelOpsArb } from "./_acp-ownership-model-openings.ts";
import type { ModelOp } from "./_acp-ownership-model-ops.ts";
import { playedOver } from "./_acp-ownership-played.ts";

/*
 * The lanes of the generated ownership model (`acp-ownership-model.service.integration.test.ts` and its
 * `-part2`/`-part3` files). Each lane has its own fixed seed and 60 runs, split into parts of 20 in separate files,
 * so the suite can cut the slowest file and play the parts side by side without changing a single run of any lane.
 */

/**
 * `SEATD_OWNERSHIP_SURVEY=1` plays the same runs to the end without failing at the first violation and prints every
 * kind of violation found with the shortest run that showed it, one line for each lane part (`runs X-Y`): what the
 * model finds, as a list. Run all three files to see all 60 runs of each lane.
 */
const FIXED_SEED = 20_261_215;
/** The seed of the runs: the fixed one, or another a run is asked to play with `SEATD_OWNERSHIP_SEED`. */
const SEED: number = Number(Bun.env.SEATD_OWNERSHIP_SEED ?? FIXED_SEED);
/**
 * With `SEATD_OWNERSHIP_FOCUS`, only the violations whose line holds these words fail a run, so that a lane shrinks
 * to the fewest operations that make that one kind of failure.
 */
const FOCUS: string = Bun.env.SEATD_OWNERSHIP_FOCUS ?? "";
const LANES = [0, 1, 2];
/** Runs for each lane: a little over a second each on the build box. */
const RUNS = 60;
/** Runs in each file: a lane's 60 runs are three contiguous parts, each in a file of its own. */
const PART_RUNS = 20;
/** How long a failing lane goes on shrinking; past it the smallest failure found so far stands. */
const SHRINK_MS = 90_000;
const TIMEOUT_MS = 1_200_000;
const IS_SURVEY = Bun.env.SEATD_OWNERSHIP_SURVEY === "1";
/** The operations that end the connection a run began on. */
const ENDS_CONNECTION: ReadonlySet<ModelOp["kind"]> = new Set(["lose", "restart", "crash", "unwritten"]);

/** Each kind of violation a lane's survey saw: how often, and the shortest run that showed it. */
type Surveyed = Map<string, { count: number; ops: readonly ModelOp[]; violation: Violation }>;

function tallied(surveyed: Surveyed, found: readonly Violation[], ops: readonly ModelOp[]): void {
  for (const violation of found) {
    const kind = `${violation.invariant}: ${violation.subject}`;
    const known = surveyed.get(kind);
    if (known === undefined || ops.length < known.ops.length) {
      surveyed.set(kind, { count: (known?.count ?? 0) + 1, ops, violation });
    } else {
      known.count += 1;
    }
  }
}

/** Whether a run's violations are the ones this run fails on. */
function failuresOf(played: { readonly violations: readonly Violation[] }): readonly Violation[] {
  return played.violations.filter((violation) => !isAccepted(violation) && nameOf(violation).includes(FOCUS));
}

/**
 * Replays the lane's first `runs` runs with `fc.assert`, so a failing run is shrunk to the few operations that make
 * it and its seed replays it, as one `fc.assert` over the lane's 60 runs does.
 */
async function replayToShrink(lane: number, host: Killer, runs: number): Promise<void> {
  let shrinkUntil: number | undefined;
  await fc.assert(
    fc.asyncProperty(modelOpsArb, async (ops) => {
      let found: readonly Violation[] = [];
      // Out of time to shrink, a run is not played: the smallest failure found so far stands.
      if (shrinkUntil === undefined || Date.now() < shrinkUntil) {
        found = failuresOf(await playedOver(ops, { host }));
      }
      if (found.length > 0) {
        shrinkUntil ??= Date.now() + SHRINK_MS;
        throw new Error(`ownership invariant violated: ${found.map(nameOf).join("; ")}`);
      }
    }),
    { numRuns: runs, seed: SEED + lane },
  );
}

/**
 * Registers the part-th 20 runs of `lane` as a test of its own, under the lane's fixed seed. The runs are drawn
 * exactly as `fc.assert` draws the lane's 60, and a failure replays the lane's prefix with `fc.assert` so it shrinks
 * and prints the seed that replays it.
 */
function defineLanePart(lane: number, part: number, host: Killer): void {
  const from = part * PART_RUNS;
  const to = from + PART_RUNS;
  test(
    `over any ordering of agent, Desktop, launcher and folder operations, every ownership invariant holds (seed ${SEED}, lane ${lane}, runs ${from}-${to - 1})`,
    async () => {
      const surveyed: Surveyed = new Map();
      const failures: Violation[] = [];
      let failedAt = -1;
      const runs = fc.sample(modelOpsArb, { numRuns: RUNS, seed: SEED + lane }).slice(from, to);
      for (const [at, ops] of runs.entries()) {
        const found = failuresOf(await playedOver(ops, { host }));
        if (IS_SURVEY) {
          tallied(surveyed, found, ops);
        } else if (found.length > 0) {
          failures.push(...found);
          failedAt = from + at;
          break;
        }
      }
      if (failedAt >= 0) {
        await replayToShrink(lane, host, failedAt + 1);
      }
      expect(failures.map(nameOf)).toEqual([]);
      if (IS_SURVEY) {
        const kinds = [...surveyed.entries()].map(([kind, seen]) => ({ kind, ...seen }));
        await Bun.write(
          Bun.stderr,
          `ownership survey, lane ${lane}, runs ${from}-${to - 1}: ${JSON.stringify(kinds)}\n`,
        );
      }
    },
    TIMEOUT_MS,
  );
}

export { defineLanePart, ENDS_CONNECTION, LANES, RUNS, SEED };
