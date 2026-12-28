import { expect, test } from "bun:test";
import fc from "fast-check";
import { type Orderings, propertyTimeoutOf } from "./_acp-model-runs.ts";
import {
  A_CALL_THEN_THE_HELD_PROMPT_ANSWERED,
  A_CARD_ANSWERED_AT_REST,
  A_REPLY_AFTER_A_CARD_AT_REST,
  A_REPLY_PAST_A_STEP_OF_CALLS,
  A_REPLY_RECORDED_LONG_AFTER_ITS_TURN,
  A_REPLY_THAT_BEGINS_AS_THE_LAST_BEGAN,
  A_REPLY_THAT_REPEATS_UNRECORDED_WORDS,
  A_REPLY_THE_DRIVER_SENDS_AFTER_ITS_TURN,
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
import { A_SECOND_REPLY_WHILE_THE_PROMPT_IS_HELD } from "./_acp-session-quiet-held-cases.ts";
import { runQuietModel } from "./_acp-session-quiet-model.ts";
import { type QuietOp, quietSessionArb } from "./_acp-session-quiet-ops.ts";
import {
  checkQuietModel,
  QUIET_MAX_OPS,
  quietOrderingsOf,
  quietSeedOf,
} from "./_acp-session-quiet-property.ts";
import { SAME_WORDS_AFTER_HELD_CALL } from "./_acp-session-quiet-steer-cases.ts";

/*
 * The quiet model over a whole session with `agy`'s transcript watched (`_acp-session-quiet-model.ts`); the companion
 * suite with no transcript watched runs in `acp-session-model-quiet-unwatched.service.test.ts` so CI workers can run
 * both 5,000-ordering properties in parallel.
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

const TIMEOUT_MS = 90_000;
const SEED: number = quietSeedOf(Bun.env.ACP_QUIET_SEED);
const WATCHED_ORDERINGS: Orderings = quietOrderingsOf(Bun.env.ACP_QUIET_RUNS);
const THIS_FILE = "apps/pipe/src/acp/acp-session-model-quiet.service.test.ts";
const COVERAGE_SEED = 20_261_217;
const COVERAGE_RUNS = 600;
const COVERAGE_SHARE = 40;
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

const LATE_STEPS: readonly [string, readonly QuietOp[], string, readonly string[]][] = [
  [
    "#481: a Stop with a card open and a queued message preserves the thought",
    [
      { kind: "user" },
      { kind: "read" },
      { kind: "reply" },
      { kind: "quiet" },
      { kind: "ask", ask: "leave" },
      { kind: "user", priority: "later" },
      { kind: "update", update: "agent_thought_chunk" },
      { kind: "interrupt" },
    ],
    "idle",
    ["a card open", "texts said", "a Stop"],
  ],
  [
    // The thought begins a turn of `agy`'s own that only its next reply ends (`A_THOUGHT_WITH_NO_PROMPT_HELD`), and the
    // reply after it is the record of what the person's turn said.
    "seed 392287550: a thought after agy answered every prompt, the person's turn still being closed",
    [
      { kind: "user", priority: "later" },
      { kind: "read" },
      { kind: "user" },
      { kind: "say", word: 0 },
      { kind: "finish", end: "end_turn" },
      { kind: "read" },
      { kind: "update", update: "agent_thought_chunk" },
      { kind: "reply" },
      { kind: "quiet" },
    ],
    "running",
    ["texts said"],
  ],
  ["exit with a card at rest", AN_EXIT_WITH_A_CARD_OPEN, "idle", ["a card open", "agy exits"]],
  ["thought after a drawn reply", A_THOUGHT_AFTER_A_DRAWN_REPLY, "idle", ["a person's turn open"]],
  [
    "stopped own turn recorded after a late read",
    A_STOPPED_TURN_RECORDED_AFTER_A_LATE_READ,
    "idle",
    ["a Stop", "texts said"],
  ],
  ["more text after a recorded reply", MORE_TEXT_AFTER_A_RECORDED_REPLY, "idle", ["a person's turn open"]],
  ["seeds 1601757251 and -1598450967", THE_REVIEWERS_SEEDS, "idle", ["texts said"]],
  [
    "-1598450967: older answer while a copy is owed",
    AN_OLDER_ANSWER_WHILE_A_COPY_IS_OWED,
    "idle",
    ["a person's turn open"],
  ],
  [
    "-49158804: Stop between words while a copy is owed",
    A_STOP_BETWEEN_WORDS_WHILE_A_COPY_IS_OWED,
    "idle",
    ["a Stop"],
  ],
  [
    "-300977751: Stop mid self-turn after the same reply",
    A_STOP_MID_SELF_TURN_AFTER_SAME_REPLY,
    "idle",
    ["a Stop", "texts said"],
  ],
  [
    // The second reply is the record the ended turn awaited: left awaited, it took `agy`'s own reply for that record,
    // and the turn of its own, its call open, was shown running with nothing left to end it.
    "seed 18472240: agy's own reply after a second reply read while it held the prompt",
    A_SECOND_REPLY_WHILE_THE_PROMPT_IS_HELD,
    "idle",
    ["texts said"],
  ],
];
// Check the state before the model closes its input. Teardown would otherwise hide an open card or turn.
test("after a late transcript step or Stop, Desktop retains only the work not yet answered", async () => {
  for (const [label, ops, state, reached] of LATE_STEPS) {
    const found = await runQuietModel(ops);
    expect(found.broken, label).toEqual([]);
    expect([...found.reached], label).toEqual(expect.arrayContaining(reached));
    const at = found.trace.findIndex((event) => event.kind === "ops_end");
    expect(at, label).toBeGreaterThan(0);
    const view = desktopViewOf(found.trace, at);
    expect([view.told, view.cards.size], label).toEqual([state, 0]);
  }
});

test("a quiet turn ends within two settle waits despite trailing work or a card at rest", async () => {
  const endings = [
    ["one thought after the reply", ONE_THOUGHT_AFTER_THE_REPLY],
    ["an unrecorded call after the reply", AN_UNRECORDED_CALL_AFTER_THE_REPLY],
    ["a reply after a card answered at rest", A_REPLY_AFTER_A_CARD_AT_REST],
    ["a card answered at rest", A_CARD_ANSWERED_AT_REST],
    [
      "a person's reply the transcript wrote first, which the driver sends whole after the turn",
      A_REPLY_THE_DRIVER_SENDS_AFTER_ITS_TURN,
    ],
    ["a call of agy's own, then its answer to the prompt it held", A_CALL_THEN_THE_HELD_PROMPT_ANSWERED],
    [
      "a thought after a reply the driver streamed whole, then agy's answer to the prompt it held",
      A_THOUGHT_AFTER_A_WHOLE_REPLY_THEN_THE_ANSWER,
    ],
  ] as const;
  for (const [name, ops] of endings) {
    const found = await runQuietModel(ops);
    expect(found.broken, name).toEqual([]);
    expect(found.checked, name).toBeGreaterThan(0);
  }
});

test("late or repeated replies are drawn once per turn and settle", async () => {
  const replies = [
    [
      "a reply that begins as the last one began, after a reply the driver still owed",
      A_REPLY_THAT_BEGINS_AS_THE_LAST_BEGAN,
    ],
    ["the same reply in two turns in a row", THE_SAME_REPLY_TWICE],
    ["a transcript call before the driver repeats the previous reply", SAME_WORDS_AFTER_HELD_CALL],
    [
      "a person's reply the transcript records long after the turn ended",
      A_REPLY_RECORDED_LONG_AFTER_ITS_TURN,
    ],
  ] as const;
  for (const [name, ops] of replies) {
    const found = await runQuietModel(ops);
    expect(found.broken, name).toEqual([]);
    expect(found.reached.has("texts said"), name).toBe(true);
    expect(found.checked, name).toBeGreaterThan(0);
  }
});

test("the record of agy's own words never draws a second copy across step and turn boundaries", async () => {
  const records = [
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
  ] as const;
  for (const [name, ops] of records) {
    const found = await runQuietModel(ops);
    expect(found.broken, name).toEqual([]);
    expect(found.reached.has("texts said"), name).toBe(true);
  }
});

test("a thought of agy's own with no prompt held stays running until agy's next reply, which ends it", async () => {
  const open = await runQuietModel(A_THOUGHT_WITH_NO_PROMPT_HELD);
  const opsEnd = open.trace.findIndex((event) => event.kind === "ops_end");
  expect(open.broken).toEqual([]);
  expect(desktopViewOf(open.trace.slice(0, opsEnd)).told).toBe("running");
  const ended = await runQuietModel([
    ...A_THOUGHT_WITH_NO_PROMPT_HELD,
    { kind: "say", word: 0 },
    { kind: "reply" },
    { kind: "quiet" },
  ]);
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
    const draws = fc.sample(quietSessionArb(QUIET_MAX_OPS), {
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

test(
  `over any session, Desktop's state, text and answers hold, and a reply nothing but the driver, answers and settled cards follow ends the turn, and any of agy's own, within two settle waits (ACP_QUIET_SEED=${SEED}, ${WATCHED_ORDERINGS.runs} orderings)`,
  async () => {
    const ran = await checkQuietModel({
      hasTranscript: true,
      orderings: WATCHED_ORDERINGS,
      seed: SEED,
      file: THIS_FILE,
    });
    expect(ran).toBeGreaterThanOrEqual(WATCHED_ORDERINGS.runs);
  },
  propertyTimeoutOf(WATCHED_ORDERINGS),
);
