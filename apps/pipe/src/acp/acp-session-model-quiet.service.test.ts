import { expect, test } from "bun:test";
import fc from "fast-check";
import { checkLimitsOf, type Orderings, orderingsOf, passOf, propertyTimeoutOf } from "./_acp-model-runs.ts";
import {
  A_CALL_THEN_THE_HELD_PROMPT_ANSWERED,
  A_CARD_ANSWERED_AT_REST,
  A_REPLY_ACP_SENDS_AFTER_ITS_TURN,
  A_REPLY_AFTER_A_CARD_AT_REST,
  A_REPLY_PAST_A_STEP_OF_CALLS,
  A_REPLY_RECORDED_LONG_AFTER_ITS_TURN,
  A_REPLY_THAT_BEGINS_AS_THE_LAST_BEGAN,
  A_REPLY_THAT_REPEATS_UNRECORDED_WORDS,
  A_STOP_BEFORE_THE_RECORD_OF_OWN_TEXT,
  A_STOP_BETWEEN_WORDS_WHILE_A_COPY_IS_OWED,
  A_STOPPED_TURN_RECORDED_AFTER_A_LATE_READ,
  A_THOUGHT_AFTER_A_DRAWN_REPLY,
  A_THOUGHT_AFTER_A_WHOLE_REPLY_THEN_THE_ANSWER,
  A_THOUGHT_WITH_NO_PROMPT_HELD,
  AN_EXIT_WITH_A_CARD_OPEN,
  AN_OLDER_ANSWER_WHILE_A_COPY_IS_OWED,
  AN_UNRECORDED_CALL_AFTER_THE_REPLY,
  MORE_TEXT_AFTER_A_RECORDED_REPLY,
  ONE_THOUGHT_AFTER_THE_REPLY,
  OWN_TEXT_OVER_TWO_TURNS,
  THE_REVIEWERS_SEEDS,
  THE_SAME_REPLY_TWICE,
  THE_SAME_WORDS_PAST_A_RECORDED_REPLY,
  WORDS_WHILE_A_CALL_RUNS,
} from "./_acp-session-quiet-cases.ts";
import { desktopViewOf } from "./_acp-session-quiet-checks.ts";
import { QUIET_EXCEPTIONS } from "./_acp-session-quiet-exceptions.ts";
import { runQuietModel } from "./_acp-session-quiet-model.ts";
import { type QuietOp, quietSessionArb } from "./_acp-session-quiet-ops.ts";

/*
 * The quiet model over a whole session (`_acp-session-quiet-model.ts`): whatever Desktop and `agy` do (messages,
 * cards, a Stop, `agy` exiting, a mode change, a start-session approval, the launcher's drain, Desktop closing its
 * input mid-run, and `agy`'s transcript), Desktop is never told `idle` while a person's turn is open, shows
 * `requires_action` exactly while a card is open, sees every text `agy` streams drawn once and in order, has every
 * request answered, and once `agy`'s transcript replied, every prompt it
 * was given is read, no card is open and only ACP lines, answers and settled cards follow, and any turn of `agy`'s own
 * since has ended, is told the turn ended within two settle waits; with no transcript watched, once `agy` holds no
 * prompt and no card is open, it is not left told `running`. A failure is shrunk to its shortest sequence and printed
 * with the command that replays it; the seed is in each property's name, as in `acp-session-model.service.test.ts`.
 */

const A_STOP_MID_SELF_TURN_AFTER_SAME_REPLY: readonly QuietOp[] = [
  { kind: "user" },
  { kind: "read" },
  { kind: "say", word: 0 },
  { kind: "reply" },
  { kind: "quiet" },
  { kind: "say", word: 0 },
  { kind: "interrupt" },
  { kind: "say", word: 1 },
  { kind: "finish", end: "end_turn" },
  { kind: "reply" },
];

const MAX_OPS = 30;
/**
 * Sessions each property covers on every runner (`_acp-model-runs.ts`). With the settling tail the generator reaches
 * quiescence in about half of its draws, so 5,000 watched sessions check about 2,500 of them, where main's 5,000
 * draws checked about 160; every named situation still comes in hundreds of times. `ACP_QUIET_RUNS` sets both.
 */
const WATCHED_RUNS = 5000;
const RUNS = 5000;
const TIMEOUT_MS = 90_000;
const [DRAWN_SEED = 0] = fc.sample(fc.noBias(fc.integer()), 1);
const SEED: number = seedOf(Bun.env.ACP_QUIET_SEED);
const WATCHED_ORDERINGS: Orderings = orderingsOf(WATCHED_RUNS, {
  name: "ACP_QUIET_RUNS",
  text: Bun.env.ACP_QUIET_RUNS,
});
const ORDERINGS: Orderings = orderingsOf(RUNS, { name: "ACP_QUIET_RUNS", text: Bun.env.ACP_QUIET_RUNS });
const THIS_FILE = "apps/pipe/src/acp/acp-session-model-quiet.service.test.ts";
/**
 * The coverage check's own, fixed draw, of which at least one in `COVERAGE_SHARE` must reach quiescence: a Stop, an
 * exit, a close, a card left open or ACP beginning a turn of `agy`'s own each keep a run from it, so it is rarer than
 * when the model had none of them.
 */
const COVERAGE_SEED = 20_261_217;
const COVERAGE_RUNS = 600;
const COVERAGE_SHARE = 40;
/** Everything the fixed draw must reach: each operation taking effect, and each check with something to check. */
const MUST_REACH: readonly string[] = [
  "a Stop",
  "agy exits",
  "a mode change",
  "a start-session card",
  "a drain",
  "a close mid-run",
  "a person's turn open",
  "a card open",
  "no card open",
  "texts said",
];

function seedOf(text: string | undefined): number {
  if (text === undefined) {
    return DRAWN_SEED;
  }
  const seed = Number(text);
  if (text.trim() === "" || !Number.isSafeInteger(seed)) {
    throw new Error(`ACP_QUIET_SEED must be an integer; got "${text}"`);
  }
  return seed;
}

test.each([
  ["agy exits with a card open at rest", AN_EXIT_WITH_A_CARD_OPEN, true],
  ["agy exits with a card open at rest, with no transcript watched", AN_EXIT_WITH_A_CARD_OPEN, false],
  ["a thought after a reply the transcript drew", A_THOUGHT_AFTER_A_DRAWN_REPLY, true],
  [
    "a stopped turn of agy's own the transcript records after a late read of the prompt",
    A_STOPPED_TURN_RECORDED_AFTER_A_LATE_READ,
    true,
  ],
  ["more text after a reply the transcript recorded in the turn", MORE_TEXT_AFTER_A_RECORDED_REPLY, true],
  ["the reviewer's seeds 1601757251 and -1598450967, shrunk", THE_REVIEWERS_SEEDS, true],
  [
    "an older prompt's answer while a copy is owed (seed -1598450967, shrunk)",
    AN_OLDER_ANSWER_WHILE_A_COPY_IS_OWED,
    true,
  ],
  [
    "a Stop between words said while a copy is owed (seed -49158804, shrunk)",
    A_STOP_BETWEEN_WORDS_WHILE_A_COPY_IS_OWED,
    true,
  ],
  [
    "a Stop mid self-turn after the same reply (seed -300977751, shrunk)",
    A_STOP_MID_SELF_TURN_AFTER_SAME_REPLY,
    true,
  ],
] satisfies [string, readonly QuietOp[], boolean][])(
  "%s: every invariant holds",
  async (_name, ops, hasTranscript) => {
    const found = await runQuietModel(ops, hasTranscript);
    expect(found.broken).toEqual([]);
  },
);

test.each([
  ["one thought after the reply", ONE_THOUGHT_AFTER_THE_REPLY],
  ["an unrecorded call after the reply", AN_UNRECORDED_CALL_AFTER_THE_REPLY],
  ["a reply after a card answered at rest", A_REPLY_AFTER_A_CARD_AT_REST],
  ["a card answered at rest", A_CARD_ANSWERED_AT_REST],
  [
    "a person's reply the transcript wrote first, which ACP sends whole after the turn",
    A_REPLY_ACP_SENDS_AFTER_ITS_TURN,
  ],
  ["a call of agy's own, then its answer to the prompt it held", A_CALL_THEN_THE_HELD_PROMPT_ANSWERED],
  [
    "a thought after a reply ACP streamed whole, then agy's answer to the prompt it held",
    A_THOUGHT_AFTER_A_WHOLE_REPLY_THEN_THE_ANSWER,
  ],
])("%s: Desktop is told the turn ended within two settle waits", async (_name, ops) => {
  const found = await runQuietModel(ops);
  expect(found.broken).toEqual([]);
  expect(found.checked).toBeGreaterThan(0);
});

test.each([
  [
    "a reply that begins as the last one began, after a reply ACP still owed",
    A_REPLY_THAT_BEGINS_AS_THE_LAST_BEGAN,
  ],
  ["the same reply in two turns in a row", THE_SAME_REPLY_TWICE],
  ["a person's reply the transcript records long after the turn ended", A_REPLY_RECORDED_LONG_AFTER_ITS_TURN],
])("%s: every text is drawn exactly once, and the turn ends", async (_name, ops) => {
  const found = await runQuietModel(ops);
  expect(found.broken).toEqual([]);
  expect(found.reached.has("texts said")).toBe(true);
  expect(found.checked).toBeGreaterThan(0);
});

// Turns `agy` began over ACP with no prompt given: the quiet end is the session model's to check, the text is this one's.
test.each([
  [
    "agy's own reply, recorded after a step of calls that holds what it said first",
    A_REPLY_PAST_A_STEP_OF_CALLS,
  ],
  ["agy's own text, recorded after a Stop that found no turn open", A_STOP_BEFORE_THE_RECORD_OF_OWN_TEXT],
  ["agy's own text over two of its turns, recorded as one step", OWN_TEXT_OVER_TWO_TURNS],
  ["agy's own words said while a call runs, recorded after its turn ended", WORDS_WHILE_A_CALL_RUNS],
  [
    "the same words said past a recorded reply, recorded after the turn",
    THE_SAME_WORDS_PAST_A_RECORDED_REPLY,
  ],
])("%s: every text is drawn exactly once", async (_name, ops) => {
  const found = await runQuietModel(ops);
  expect(found.broken).toEqual([]);
  expect(found.reached.has("texts said")).toBe(true);
});

test("a thought of agy's own with no prompt held stays running until agy's next reply, which ends it", async () => {
  const open = await runQuietModel(A_THOUGHT_WITH_NO_PROMPT_HELD);
  const opsEnd = open.trace.findIndex((event) => event.kind === "ops_end");
  expect(open.broken).toEqual([]);
  expect(desktopViewOf(open.trace.slice(0, opsEnd)).told).toBe("running");
  const ended = await runQuietModel([...A_THOUGHT_WITH_NO_PROMPT_HELD, { kind: "reply" }, { kind: "quiet" }]);
  const endedOpsEnd = ended.trace.findIndex((event) => event.kind === "ops_end");
  expect(ended.broken).toEqual([]);
  expect(desktopViewOf(ended.trace.slice(0, endedOpsEnd)).told).toBe("idle");
});

test("agy's own reply that repeats an ended turn's unrecorded words, while its call runs, is read as their record: the turn stays running until a person's message", async () => {
  const open = await runQuietModel(A_REPLY_THAT_REPEATS_UNRECORDED_WORDS);
  const opsEnd = open.trace.findIndex((event) => event.kind === "ops_end");
  expect(open.broken).toEqual([]);
  expect(desktopViewOf(open.trace.slice(0, opsEnd)).told).toBe("running");
  const ended = await runQuietModel([...A_REPLY_THAT_REPEATS_UNRECORDED_WORDS, { kind: "user" }]);
  expect(ended.broken).toEqual([]);
});

test.each([
  ["a thought", [{ kind: "update", update: "agent_thought_chunk" }, { kind: "quiet" }]],
  [
    "a call and its answer",
    [
      { kind: "update", update: "tool_call" },
      { kind: "update", update: "tool_call_update" },
      { kind: "quiet" },
    ],
  ],
  [
    "text after the person's turn ended, and a card answered",
    [
      { kind: "user" },
      { kind: "finish", end: "end_turn" },
      { kind: "update", update: "agent_message_chunk" },
      { kind: "ask", method: "session/request_permission", isIdReused: false },
      { kind: "answer", pick: 0, isAllowed: true },
      { kind: "quiet" },
    ],
  ],
] satisfies [string, QuietOp[]][])(
  "with no transcript watched, %s from agy holding no prompt leaves Desktop idle",
  async (_name, ops) => {
    const found = await runQuietModel(ops, false);
    expect(found.broken).toEqual([]);
    expect(found.checked).toBeGreaterThan(0);
  },
);

test("each known violation still happens in its state, so its excuse never outlives the behavior", async () => {
  const shown: string[] = [];
  for (const exception of QUIET_EXCEPTIONS) {
    const found = await runQuietModel(exception.minimal);
    if (found.broken.length === 0 && found.excused.includes(exception.name)) {
      shown.push(exception.name);
    }
  }
  expect(shown).toEqual(QUIET_EXCEPTIONS.map((exception) => exception.name));
});

test(
  "over a fixed draw, the generator reaches every operation and check, and quiescence often",
  async () => {
    const draws = fc.sample(quietSessionArb(MAX_OPS), {
      seed: COVERAGE_SEED,
      numRuns: COVERAGE_RUNS,
    });
    let quiescent = 0;
    const reached = new Set<string>();
    for (const ops of draws) {
      const found = await runQuietModel(ops);
      if (found.checked > 0) {
        quiescent += 1;
      }
      for (const name of [...found.reached, ...found.excused]) {
        reached.add(name);
      }
    }
    expect(MUST_REACH.filter((name) => !reached.has(name))).toEqual([]);
    expect(quiescent).toBeGreaterThanOrEqual(COVERAGE_RUNS / COVERAGE_SHARE);
  },
  TIMEOUT_MS,
);

/** Runs the property over drawn sessions, transcript watched or not; throws a find with its replay; says how many. */
async function checkQuietModel(hasTranscript: boolean, orderings: Orderings): Promise<number> {
  const details = await passOf(
    fc.check(
      // Whether an `agy` reads what one before it was lost holding is not known of a real one: drawn each way.
      fc.asyncProperty(quietSessionArb(MAX_OPS), fc.boolean(), async (ops, isRead) => {
        const { broken } = await runQuietModel(ops, hasTranscript, isRead);
        if (broken.length > 0) {
          throw new Error(broken.join("; "));
        }
      }),
      { ...checkLimitsOf(orderings), seed: SEED },
    ),
    () => `ACP_QUIET_SEED=${SEED} ACP_QUIET_RUNS=${orderings.runs} bun test ${THIS_FILE}`,
  );
  return details.numRuns;
}

test(
  `over any session, Desktop's state, text and answers hold, and a reply nothing but ACP, answers and settled cards follow ends the turn, and any of agy's own, within two settle waits (ACP_QUIET_SEED=${SEED}, ${WATCHED_ORDERINGS.runs} orderings)`,
  async () => {
    expect(await checkQuietModel(true, WATCHED_ORDERINGS)).toBeGreaterThanOrEqual(WATCHED_ORDERINGS.runs);
  },
  propertyTimeoutOf(WATCHED_ORDERINGS),
);

test(
  `over any session with no transcript watched, Desktop's state, text and answers hold, and Desktop is idle once agy holds no prompt and no card is open (ACP_QUIET_SEED=${SEED}, ${ORDERINGS.runs} orderings)`,
  async () => {
    expect(await checkQuietModel(false, ORDERINGS)).toBeGreaterThanOrEqual(ORDERINGS.runs);
  },
  propertyTimeoutOf(ORDERINGS),
);
