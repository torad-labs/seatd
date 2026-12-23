import { expect, test } from "bun:test";
import fc from "fast-check";
import { DEFAULT_FLAGS } from "./_acp-model-config.ts";
import { checkLimitsOf, type Orderings, orderingsOf, passOf, propertyTimeoutOf } from "./_acp-model-runs.ts";
import { ECHO_REGRESSIONS, EXCUSED_ECHO_REGRESSIONS } from "./_acp-session-echo-regressions.ts";
import { GIVE_BACK_REGRESSIONS } from "./_acp-session-give-back-regressions.ts";
import { JOINED_REGRESSIONS } from "./_acp-session-joined-regressions.ts";
import { CHANGE_REGRESSIONS } from "./_acp-session-model-change-regressions.ts";
import { CLOSE_REGRESSIONS } from "./_acp-session-model-close-regressions.ts";
import { SITUATIONS, type Situation, situationsOf } from "./_acp-session-model-coverage.ts";
import { EXCEPTIONS, nameOf, runModel, unexcused } from "./_acp-session-model-exceptions.ts";
import { OPENER_REGRESSIONS } from "./_acp-session-model-opener-regressions.ts";
import { launchFlagsArb, type ModelOp, modelOpArb } from "./_acp-session-model-ops.ts";
import { PASSED_SEND_NOW_REGRESSIONS } from "./_acp-session-model-passed-send-now-regressions.ts";
import { QUESTION_REGRESSIONS } from "./_acp-session-model-question-regressions.ts";
import { REGRESSIONS } from "./_acp-session-model-regressions.ts";
import { EXCUSED_RESENT_REGRESSIONS, RESENT_REGRESSIONS } from "./_acp-session-model-resent-regressions.ts";
import {
  EXCUSED_RETURNED_SEND_NOW_REGRESSIONS,
  RETURNED_SEND_NOW_REGRESSIONS,
} from "./_acp-session-model-returned-send-now-regressions.ts";
import { SEND_NOW_REGRESSIONS } from "./_acp-session-model-send-now-regressions.ts";
import { SWEEP_EXCUSED_REGRESSIONS, SWEEP_REGRESSIONS } from "./_acp-session-model-sweep-regressions.ts";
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
 * Time passes on the translator's timer port: the run's clock is a manual one (`turnTimer`), and the `advance`
 * operation moves it by a tick or by the model's wait, so an unsolicited reply can end by quiet (`armAcpIdleTimer`,
 * `unsolicitedIdleMs`) and any wait that comes due fires in its place. The other waits the translator sets on that
 * port are exercised where their surfaces are generated: a reply step's settle wait, a turn's quiet end and a
 * card's timeout in the quiet model (`acp-session-model-quiet.service.test.ts`), which has a transcript and a manual
 * clock, and the background turn's end at its reply in `acp-turn-background-model.service.test.ts`. Waits whose
 * surface this model does not generate — a typed skill's roster settle, a held prompt's cancel timeout, a forwarded
 * MCP call's timeout, a peer inbox read, a command or subagent stop's settle, the hook shutdown budget, and the open
 * gate — still run on the same port, so their tests can move it and production keeps the system clock. The hook
 * adapter's per-command timeout and drain grace are process-edge timers, not this port. `agy`'s transcript here holds
 * only its reads of the prompts it took (`_acp-model-reads.ts`), not the attempts `agy` throws away nor a reply it
 * records.
 */

const MAX_OPS = 40;
/**
 * Orderings a check covers on every runner (`_acp-model-runs.ts`): about ten seconds on Linux, up to twenty on hosted
 * macOS. The rarest situation in `_acp-session-model-coverage.ts` comes in about one draw in two hundred, so this many
 * reach it about twenty-five times.
 */
const RUNS = 5000;
const [DRAWN_SEED = 0] = fc.sample(fc.noBias(fc.integer()), 1);
/** `ACP_MODEL_SEED` and `ACP_MODEL_PATH` replay a failure; a run without them draws a seed of its own. */
const SEED = seedOf(Bun.env.ACP_MODEL_SEED);
const PATH: string | undefined = Bun.env.ACP_MODEL_PATH;
const THIS_FILE = "apps/pipe/src/acp/acp-session-model.service.test.ts";
/** `ACP_MODEL_RUNS` asks for another count, as the long sweep does (`bun run sweep:acp-model`, CONTRIBUTING.md). */
const ORDERINGS: Orderings = orderingsOf(RUNS, { name: "ACP_MODEL_RUNS", text: Bun.env.ACP_MODEL_RUNS });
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

const sequenceArb: fc.Arbitrary<ModelOp[]> = fc.array(modelOpArb, { maxLength: MAX_OPS, size: "max" });

/** The command that replays this run, from its smallest failing ordering's `path` when it has one. */
function replayCommand(path: string | null): string {
  let knobs = `ACP_MODEL_SEED=${SEED}`;
  const replayPath = path ?? PATH;
  if (replayPath !== undefined) {
    knobs += ` ACP_MODEL_PATH=${replayPath}`;
  }
  if (ORDERINGS.isAsked) {
    knobs += ` ACP_MODEL_RUNS=${ORDERINGS.runs}`;
  }
  return `${knobs} bun test ${THIS_FILE}`;
}

test(
  `over any ordering of Desktop and agent operations, every invariant holds (ACP_MODEL_SEED=${SEED}, ${ORDERINGS.runs} orderings)`,
  async () => {
    const details = await passOf(
      fc.check(
        fc.asyncProperty(launchFlagsArb, sequenceArb, async (flags, ops) => {
          expect(unexcused(await runModel(ops, flags))).toEqual([]);
        }),
        {
          ...checkLimitsOf(ORDERINGS),
          seed: SEED,
          ...(PATH !== undefined && { path: PATH, endOnFailure: true }),
        },
      ),
      replayCommand,
    );
    let minimum = ORDERINGS.runs;
    if (PATH !== undefined) {
      minimum = 1;
    }
    expect(details.numRuns).toBeGreaterThanOrEqual(minimum);
  },
  propertyTimeoutOf(ORDERINGS),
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
    ...SWEEP_REGRESSIONS,
    ...RESENT_REGRESSIONS,
    ...CHANGE_REGRESSIONS,
    ...QUESTION_REGRESSIONS,
    ...READ_REGRESSIONS,
    ...JOINED_REGRESSIONS,
    ...CLOSE_REGRESSIONS,
    ...ECHO_REGRESSIONS,
    ...RETURNED_SEND_NOW_REGRESSIONS,
  ].map((regression) => [regression.name, regression] as const),
)("%s: the sequence that showed it holds every invariant", async (_name, regression) => {
  // No exception may excuse what these show: every invariant holds, not only the ones nothing excuses.
  const { violations } = await runModel(regression.ops, regression.flags);
  expect(violations.map(nameOf)).toEqual([]);
});

test.each(
  [
    ...SEND_NOW_REGRESSIONS,
    ...SWEEP_EXCUSED_REGRESSIONS,
    ...TWICE_REGRESSIONS,
    ...PASSED_SEND_NOW_REGRESSIONS,
    ...EXCUSED_RETURNED_SEND_NOW_REGRESSIONS,
    ...EXCUSED_RESENT_REGRESSIONS,
    ...OPENER_REGRESSIONS,
    ...HELD_REGRESSIONS,
    ...LOST_COPY_REGRESSIONS,
    ...GIVE_BACK_REGRESSIONS,
    ...EXCUSED_ECHO_REGRESSIONS,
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

test("queue variant keeps the earlier prompt open across deliver and handles a refused opener after a steer", async () => {
  const found = await runModel(
    [
      { kind: "user" },
      { kind: "user" },
      { kind: "deliver" },
      { kind: "finish", end: "failed" },
      { kind: "finish", end: "end_turn" },
    ],
    { ...DEFAULT_FLAGS, agentVariant: "queue" },
  );
  expect(unexcused(found)).toEqual([]);
  expect(situationsOf(found.trace).has("an opening prompt refused after a steer was taken")).toBe(true);
});

test("steer_cancelled variant answers the earlier prompt cancelled when a steer is taken", async () => {
  const found = await runModel(
    [{ kind: "user" }, { kind: "user" }, { kind: "deliver" }, { kind: "finish", end: "end_turn" }],
    { ...DEFAULT_FLAGS, agentVariant: "steer_cancelled" },
  );
  expect(unexcused(found)).toEqual([]);
  expect(situationsOf(found.trace).has("an earlier prompt answered cancelled when a steer is taken")).toBe(
    true,
  );
});

test("a turn whose only visible output is a plan update is not resent after agy exits", async () => {
  const found = await runModel(
    [{ kind: "user" }, { kind: "update", update: "plan" }, { kind: "exit", isPromptFirst: false }],
    DEFAULT_FLAGS,
  );
  expect(unexcused(found)).toEqual([]);
  const prompts = found.trace.filter((event) => event.kind === "prompt");
  expect(prompts).toHaveLength(1);
});

test.each(["current_mode_update", "config_option_update"] as const)(
  "a turn whose only update is %s still revives and resends after agy exits",
  async (update) => {
    const found = await runModel(
      [{ kind: "user" }, { kind: "update", update }, { kind: "exit", isPromptFirst: false }],
      DEFAULT_FLAGS,
    );
    expect(unexcused(found)).toEqual([]);
    const prompts = found.trace.filter((event) => event.kind === "prompt");
    expect(prompts).toHaveLength(2);
  },
);
