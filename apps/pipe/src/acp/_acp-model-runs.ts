import fc, { type UniversalPlugin } from "fast-check";

/*
 * How many orderings a generated model's property checks (the session, quiet and background-turn models), and how long
 * it may take. Each checks a fixed count on every runner, so a pass covers the count its name gives, whatever the
 * machine; a knob of its own asks for another, as a long sweep does. A seed names the same orderings only on the same
 * tree: the arbitraries draw them, so a change to an arbitrary, or to what it imports, draws others from that seed, and
 * a change to the code under test may fail an ordering the seed drew before. A seed that passed on one tree says
 * nothing about another.
 */

/** A run that hangs fails as itself, with its seed, instead of as the test's timeout. */
const RUN_TIMEOUT_MS = 10_000;
/**
 * The latest a property's generation and shrinking go on. It bounds shrinking, not checking: reaching it fails the
 * property, so a pass has always run every ordering asked for. Shrinking a hang costs `RUN_TIMEOUT_MS` for each smaller
 * ordering that still hangs. The hangs measured shrank in 3 to 32 steps, under six minutes, but nothing bounds the
 * steps, and CI's test leg ends at 20 minutes, its setup and the shard's other files included. Reaching this ends
 * shrinking inside the leg, and fast-check prints the smallest ordering it had and the command that replays it.
 */
const DEADLINE_CAP_MS = 600_000;
/** The test's own timeout comes this long after the deadline, so fast-check's report, not the runner's, ends it. */
const REPORT_GRACE_MS = 30_000;

/** What fast-check is given to check `runs` orderings: every one, each failing alone, by a deadline that fails. */
interface CheckLimits {
  readonly numRuns: number;
  readonly plugins: UniversalPlugin[];
}

/** The orderings `knob` asks for in `text`, or none when unset; refused at once when not a positive whole number. */
function runsOf(text: string | undefined, knob: string): number | undefined {
  if (text === undefined) {
    return undefined;
  }
  const runs = Number(text);
  if (!Number.isSafeInteger(runs) || runs <= 0) {
    throw new Error(`${knob} must be a positive whole number; got "${text}"`);
  }
  return runs;
}

/** The deadline for `runs` orderings: as long as every one of them may take, and never past `DEADLINE_CAP_MS`. */
function deadlineOf(runs: number): number {
  return Math.min(runs * RUN_TIMEOUT_MS, DEADLINE_CAP_MS);
}

/**
 * The deadline is outermost, so it ends a run still waiting on its own timeout. Reached before a failure, it fails the
 * property as interrupted; reached while shrinking one, fast-check reports the smallest ordering it had.
 */
function checkLimitsOf(runs: number): CheckLimits {
  return {
    numRuns: runs,
    plugins: [
      fc.interruptAfterTimeLimit(deadlineOf(runs), { failOnInterrupt: true }),
      fc.timeout(RUN_TIMEOUT_MS),
    ],
  };
}

/** A property's own timeout over `runs` orderings. */
function propertyTimeoutOf(runs: number): number {
  return deadlineOf(runs) + REPORT_GRACE_MS;
}

export { checkLimitsOf, propertyTimeoutOf, runsOf };
