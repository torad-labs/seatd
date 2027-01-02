import fc, { type RunDetails, type UniversalPlugin } from "fast-check";

/*
 * How many orderings a generated model's property checks, and how long it may take. A property that uses this checks a
 * fixed count on every runner, so a pass covers the count its name gives, whatever the machine; a knob of its own asks
 * for another, as a long sweep does. The session, quiet and background-turn models use it.
 *
 * A seed names the same orderings only on the same tree: the arbitraries alone draw them, so a change to an arbitrary,
 * or to what it imports, draws others from that seed, while a change only to the code under test draws the same ones
 * and may fail one of them. A seed that passed on one tree says nothing about another.
 */

/** A run that hangs fails as itself, with its seed, instead of as the test's timeout. */
const RUN_TIMEOUT_MS = 10_000;
/**
 * The latest a property at its default count may go on, generating and shrinking together: CI runs the default count,
 * and its test leg ends at 20 minutes, its setup and the shard's other files included. A default run that has not
 * checked every ordering by then fails as interrupted, so for the default count this bounds the whole run, not only
 * shrinking. 450 s keeps the quiet model's two properties (each with `RUN_TIMEOUT_MS` and `REPORT_GRACE_MS`) and its
 * 90 s coverage test inside the leg: 2 * (450 + 10 + 30) + 90 = 1070 s. A count asked through a knob is a sweep,
 * which CI does not run, and is not held to it.
 */
const DEADLINE_CAP_MS = 450_000;
/** The test's own timeout comes this long after the deadline, so fast-check's report, not the runner's, ends it. */
const REPORT_GRACE_MS = 30_000;

/** The orderings a property checks, and whether a knob asked for them rather than the property's default. */
interface Orderings {
  readonly runs: number;
  readonly isAsked: boolean;
}

/** The environment variable that may ask for another count, and its text. */
interface Knob {
  readonly name: string;
  readonly text: string | undefined;
}

/** What fast-check is given to check every one of the orderings, each failing alone, by a deadline that fails. */
interface CheckLimits {
  readonly numRuns: number;
  readonly plugins: UniversalPlugin[];
}

/** `fallback` orderings, or those `knob` asks for; refused at once when it asks for anything but a positive count. */
function orderingsOf(fallback: number, knob: Knob): Orderings {
  if (knob.text === undefined) {
    return { runs: fallback, isAsked: false };
  }
  const runs = Number(knob.text);
  if (!Number.isSafeInteger(runs) || runs <= 0) {
    throw new Error(`${knob.name} must be a positive whole number; got "${knob.text}"`);
  }
  return { runs, isAsked: true };
}

/**
 * When fast-check stops: as long as every ordering may take, held to `DEADLINE_CAP_MS` for the default count, and one
 * ordering's timeout later still, so an ordering that hangs fails on its own timeout, with its value, before the
 * deadline ends the run with none.
 */
function deadlineOf(orderings: Orderings): number {
  let limit = orderings.runs * RUN_TIMEOUT_MS;
  if (!orderings.isAsked) {
    limit = Math.min(limit, DEADLINE_CAP_MS);
  }
  return limit + RUN_TIMEOUT_MS;
}

/**
 * The deadline is outermost, so it ends a run still waiting on its own timeout. Reached before a failure, it fails the
 * property as interrupted: `fc.assert` throws, and `fc.check` rejects rather than returning the details. Reached while
 * shrinking one, fast-check reports the smallest ordering it had, with its seed and path; a suite that reads a path
 * (the session model's `ACP_MODEL_PATH`) replays it directly, and one that reads only a seed and a count redoes the
 * generation and the shrink.
 */
function checkLimitsOf(orderings: Orderings): CheckLimits {
  return {
    numRuns: orderings.runs,
    plugins: [
      fc.interruptAfterTimeLimit(deadlineOf(orderings), { failOnInterrupt: true }),
      fc.timeout(RUN_TIMEOUT_MS),
    ],
  };
}

/**
 * The details of `check` when it passed; otherwise what it found is thrown with the command `replayOf` gives: a failure
 * with fast-check's report and the path of its smallest ordering, or the deadline reached before any failure, which
 * rejects `fc.check` instead of returning details, and has no path.
 */
async function passOf<Ts>(
  check: Promise<RunDetails<Ts>>,
  replayOf: (path: string | null) => string,
): Promise<RunDetails<Ts>> {
  let details: RunDetails<Ts>;
  try {
    details = await check;
  } catch (error: unknown) {
    let message = String(error);
    if (error instanceof Error) {
      ({ message } = error);
    }
    throw new Error(`${message}\n\nReplay: ${replayOf(null)}`, { cause: error });
  }
  if (details.failed) {
    const report = fc.defaultReportMessage(details) ?? "";
    const replay = replayOf(details.counterexamplePath);
    throw new Error(`${report}\n${String(details.errorInstance)}\n\nReplay: ${replay}`);
  }
  return details;
}

/** A property's own timeout over `orderings`. */
function propertyTimeoutOf(orderings: Orderings): number {
  return deadlineOf(orderings) + REPORT_GRACE_MS;
}

export type { Orderings };
export { checkLimitsOf, orderingsOf, passOf, propertyTimeoutOf };
