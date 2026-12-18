import { expect, test } from "bun:test";
import fc from "fast-check";
import { GIVE_BACK_REGRESSIONS } from "./_acp-session-give-back-regressions.ts";
import { JOINED_REGRESSIONS } from "./_acp-session-joined-regressions.ts";
import { CHANGE_REGRESSIONS } from "./_acp-session-model-change-regressions.ts";
import { CLOSE_REGRESSIONS } from "./_acp-session-model-close-regressions.ts";
import { SITUATIONS, type Situation, situationsOf } from "./_acp-session-model-coverage.ts";
import { EXCEPTIONS, nameOf, runModel, unexcused } from "./_acp-session-model-exceptions.ts";
import { OPENER_REGRESSIONS } from "./_acp-session-model-opener-regressions.ts";
import { launchFlagsArb, type ModelOp, modelOpArb } from "./_acp-session-model-ops.ts";
import { QUESTION_REGRESSIONS } from "./_acp-session-model-question-regressions.ts";
import { REGRESSIONS } from "./_acp-session-model-regressions.ts";
import { EXCUSED_RESENT_REGRESSIONS, RESENT_REGRESSIONS } from "./_acp-session-model-resent-regressions.ts";
import { SEND_NOW_REGRESSIONS } from "./_acp-session-model-send-now-regressions.ts";
import { TWICE_REGRESSIONS } from "./_acp-session-model-twice-regressions.ts";
import {
  HELD_REGRESSIONS,
  LOST_COPY_REGRESSIONS,
  READ_REGRESSIONS,
} from "./_acp-session-read-regressions.ts";

/*
 * The generated session model: random orderings of what Desktop and `agy` can do, from a drawn launch, driven
 * through the real `runAcpSession` with every edge in memory, the invariants of `_acp-session-invariants.ts`
 * checked over the run's trace after every operation and again once Desktop's input closes. They cover the
 * protocol (every request answered once, every frame in the contract, a clean close) and the data flow: every
 * Desktop message reaches `agy` once and in order unless Desktop withdrew it, could not run it or stopped it before
 * `agy` was given it, every Desktop turn ends with one result naming its message and saying whether `agy` did its
 * messages, and every text `agy` streams reaches Desktop once, in order. A failure is shrunk to its shortest
 * sequence and printed with the command that replays it (CONTRIBUTING.md, "The session model"). The seed is in the
 * property's name, which the runner prints whether the test passes, fails or times out: a unit test may not write
 * output of its own (noConsole, and no `process` or Bun stdio in a unit test).
 *
 * Not generated here, because what follows them needs time to pass and this model steps no clock:
 * - an unsolicited reply ended by quiet (`armAcpIdleTimer`, `unsolicitedIdleMs`);
 * - a reply step settled by quiet (`scheduleReplySettle`, `replySettleMs`);
 * - a discarded attempt `agy` never retries (acp-turn-discard.service.ts, `retryWaitMs`);
 * - a typed skill held for `agy`'s roster (`waitForRosterSettle`, `rosterSettleMs`);
 * - a cancelled background prompt `agy` never answers (`waitForCancellingPrompt`, `cancelTimeoutMs`);
 * - an MCP call or approval card Desktop never answers (`mcpCallTimeoutMs`);
 * - an immediate reply that never lands holding shutdown (`finishImmediateControls`, a fixed second);
 * - a peer inbox message's read (acp-inbox-cancel.service.ts, `readSettleMs`; the model has no peer inbox).
 * The tunable durations are set far past a run, so none fires inside one; the fixed grace is reached only at the end,
 * when a reply has not landed. `agy`'s transcript holds only its reads of the prompts it took (`_acp-model-reads.ts`):
 * not the attempts `agy` throws away, nor a turn ended at `agy`'s reply while background work holds its prompt
 * (`endTurnAtReply`), the one turn whose result may come while `agy` still holds a prompt of it. That turn has a
 * generated model of its own, with a transcript, in `acp-turn-background-model.service.test.ts`; and the end of any
 * turn at a reply that only ACP follows, with a transcript and a manual clock, in
 * `acp-session-model-quiet.service.test.ts`.
 */

const MAX_OPS = 40;
/** Ten seconds or so on the build box, depending on its load; a slower runner checks fewer (CONTRIBUTING.md). */
const RUNS = 5000;
/**
 * Generation and shrinking stop here, so a failure is reported with its replay command well before the test's own
 * timeout; a slow box runs fewer orderings, never fewer than `MIN_RUNS`.
 */
const BUDGET_MS = 45_000;
const MIN_RUNS = 1000;
/** A run that hangs fails as itself, with its seed, instead of as the test's timeout. */
const RUN_TIMEOUT_MS = 10_000;
const TIMEOUT_MS = 90_000;
const [DRAWN_SEED = 0] = fc.sample(fc.noBias(fc.integer()), 1);
/** `ACP_MODEL_SEED` and `ACP_MODEL_PATH` replay a failure; a run without them draws a seed of its own. */
const SEED = seedOf(Bun.env.ACP_MODEL_SEED);
const PATH: string | undefined = Bun.env.ACP_MODEL_PATH;
const THIS_FILE = "apps/pipe/src/acp/acp-session-model.service.test.ts";
/**
 * `ACP_MODEL_RUNS` asks for that many orderings with no time budget, as the long sweep does (`bun run sweep:acp-model`,
 * CONTRIBUTING.md); a single run still fails as itself after `RUN_TIMEOUT_MS`.
 */
const ASKED_RUNS: number | undefined = runsOf(Bun.env.ACP_MODEL_RUNS);
/** The coverage check's own, fixed draw. */
const COVERAGE_SEED = 20_261_215;
const COVERAGE_RUNS = 1000;
/** The fixed draw takes about as long as a thousand runs of the property: a few seconds, given ten times that. */
const COVERAGE_TIMEOUT_MS = 60_000;

/** The seed to replay, refused at once when it is not an integer rather than run as `NaN`. */
function seedOf(text: string | undefined): number {
  if (text === undefined) {
    return DRAWN_SEED;
  }
  const seed = Number(text);
  if (text.trim() === "" || !Number.isSafeInteger(seed)) {
    throw new Error(
      `ACP_MODEL_SEED must be an integer, as a failure's replay command gives it; got "${text}"`,
    );
  }
  return seed;
}

/** The orderings asked for, refused at once when not a positive whole number. */
function runsOf(text: string | undefined): number | undefined {
  if (text === undefined) {
    return undefined;
  }
  const runs = Number(text);
  if (!Number.isSafeInteger(runs) || runs <= 0) {
    throw new Error(`ACP_MODEL_RUNS must be a positive whole number; got "${text}"`);
  }
  return runs;
}

/** The property's own timeout: its budget's, or, for runs asked for, as long as every one of them may take. */
function propertyTimeoutOf(): number {
  if (ASKED_RUNS === undefined) {
    return TIMEOUT_MS;
  }
  return ASKED_RUNS * RUN_TIMEOUT_MS;
}

const sequenceArb: fc.Arbitrary<ModelOp[]> = fc.array(modelOpArb, { maxLength: MAX_OPS, size: "max" });

function replayCommand(details: {
  readonly seed: number;
  readonly counterexamplePath: string | null;
}): string {
  return `ACP_MODEL_SEED=${details.seed} ACP_MODEL_PATH=${details.counterexamplePath ?? ""} bun test ${THIS_FILE}`;
}

test(
  `over any ordering of Desktop and agent operations, every invariant holds (ACP_MODEL_SEED=${SEED})`,
  async () => {
    const details = await fc.check(
      fc.asyncProperty(launchFlagsArb, sequenceArb, async (flags, ops) => {
        expect(unexcused(await runModel(ops, flags))).toEqual([]);
      }),
      {
        numRuns: ASKED_RUNS ?? RUNS,
        seed: SEED,
        ...(PATH !== undefined && { path: PATH, endOnFailure: true }),
        ...(ASKED_RUNS === undefined && { interruptAfterTimeLimit: BUDGET_MS }),
        timeout: RUN_TIMEOUT_MS,
      },
    );
    if (details.failed) {
      const report = fc.defaultReportMessage(details) ?? "";
      throw new Error(`${report}\n${String(details.errorInstance)}\n\nReplay: ${replayCommand(details)}`);
    }
    let minimum = ASKED_RUNS ?? MIN_RUNS;
    if (PATH !== undefined) {
      minimum = 1;
    }
    expect(details.numRuns).toBeGreaterThanOrEqual(minimum);
  },
  propertyTimeoutOf(),
);

test("each named exception still happens, so the table never outlives the behavior it excuses", async () => {
  const shown: string[] = [];
  for (const exception of EXCEPTIONS) {
    const found = await runModel(exception.minimal, exception.flags);
    const isShown = found.violations.some(
      (violation) =>
        nameOf(violation) === nameOf(exception) && exception.holdsFor(found.trace, violation.about),
    );
    if (isShown) {
      shown.push(nameOf(exception));
    }
  }
  expect(shown).toEqual(EXCEPTIONS.map(nameOf));
});

test.each(
  [
    ...REGRESSIONS,
    ...RESENT_REGRESSIONS,
    ...CHANGE_REGRESSIONS,
    ...QUESTION_REGRESSIONS,
    ...READ_REGRESSIONS,
    ...JOINED_REGRESSIONS,
    ...CLOSE_REGRESSIONS,
  ].map((regression) => [regression.name, regression] as const),
)("%s: the sequence that showed it holds every invariant", async (_name, regression) => {
  // No exception may excuse what these show: every invariant holds, not only the ones nothing excuses.
  const { violations } = await runModel(regression.ops, regression.flags);
  expect(violations.map(nameOf)).toEqual([]);
});

test.each(
  [
    ...SEND_NOW_REGRESSIONS,
    ...TWICE_REGRESSIONS,
    ...EXCUSED_RESENT_REGRESSIONS,
    ...OPENER_REGRESSIONS,
    ...HELD_REGRESSIONS,
    ...LOST_COPY_REGRESSIONS,
    ...GIVE_BACK_REGRESSIONS,
  ].map((regression) => [regression.name, regression] as const),
)(
  "%s: the sequence that showed it breaks no invariant but those a named exception excuses",
  async (_name, regression) => {
    expect(unexcused(await runModel(regression.ops, regression.flags))).toEqual([]);
  },
);

test(
  "over a fixed draw, the generator reaches every interleaving the model names",
  async () => {
    const reached = new Map<Situation, number>();
    const draws = fc.sample(fc.tuple(launchFlagsArb, sequenceArb), {
      seed: COVERAGE_SEED,
      numRuns: COVERAGE_RUNS,
    });
    for (const [flags, ops] of draws) {
      const { trace } = await runModel(ops, flags);
      for (const situation of situationsOf(trace)) {
        reached.set(situation, (reached.get(situation) ?? 0) + 1);
      }
    }
    expect(SITUATIONS.filter((situation) => !reached.has(situation))).toEqual([]);
  },
  COVERAGE_TIMEOUT_MS,
);
