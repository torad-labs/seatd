import { expect, test } from "bun:test";
import fc from "fast-check";
import { type QuietOp, quietOpArb, runQuietModel } from "./_acp-session-quiet-model.ts";

/*
 * Quiescence over a whole session (`_acp-session-quiet-model.ts`): whatever Desktop and `agy` did before, once
 * `agy`'s transcript replied, every prompt it was given is read, no card is open and only ACP lines and settled cards
 * follow, Desktop is told the turn ended within two settle waits; and with no transcript watched, once `agy` holds no
 * prompt and no card is open, Desktop is not left told `running`. A failure is shrunk to its shortest sequence and
 * printed with the command that replays it; the seed is in each property's name, as in
 * `acp-session-model.service.test.ts`.
 */

const MAX_OPS = 30;
const RUNS = 5000;
/** Generation and shrinking stop here, so a failure is reported well before the test's own timeout. */
const BUDGET_MS = 40_000;
const MIN_RUNS = 1000;
const RUN_TIMEOUT_MS = 10_000;
const TIMEOUT_MS = 90_000;
const [DRAWN_SEED = 0] = fc.sample(fc.noBias(fc.integer()), 1);
const SEED: number = seedOf(Bun.env.ACP_QUIET_SEED);
const THIS_FILE = "apps/pipe/src/acp/acp-session-model-quiet.service.test.ts";
/** The coverage check's own, fixed draw, of which at least one in `COVERAGE_SHARE` must reach the invariant. */
const COVERAGE_SEED = 20_261_217;
const COVERAGE_RUNS = 300;
const COVERAGE_SHARE = 20;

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

/** The reviewer's: the whole reply streamed and recorded, then one thought, then nothing. */
const ONE_THOUGHT_AFTER_THE_REPLY: readonly QuietOp[] = [
  { kind: "user" },
  { kind: "read" },
  { kind: "update", update: "agent_message_chunk" },
  { kind: "reply" },
  { kind: "update", update: "agent_thought_chunk" },
  { kind: "quiet" },
];

/** A call ACP announces after the reply that the transcript never records, and a chunk of the reply again. */
const AN_UNRECORDED_CALL_AFTER_THE_REPLY: readonly QuietOp[] = [
  { kind: "user" },
  { kind: "read" },
  { kind: "work" },
  { kind: "reply" },
  { kind: "update", update: "tool_call" },
  { kind: "update", update: "agent_message_chunk" },
  { kind: "update", update: "tool_call_update" },
  { kind: "quiet" },
];

/** The model's own find: a card answered after the turn ended, and a reply of `agy`'s own while it holds the prompt. */
const A_REPLY_AFTER_A_CARD_AT_REST: readonly QuietOp[] = [
  { kind: "user" },
  { kind: "read" },
  { kind: "reply" },
  { kind: "quiet" },
  { kind: "ask", method: "session/request_permission", isIdReused: false },
  { kind: "answer", pick: 0, isAllowed: false },
  { kind: "reply" },
  { kind: "quiet" },
];

/** A card `agy` asks after the turn ended, which the person answers, and nothing after it. */
const A_CARD_ANSWERED_AT_REST: readonly QuietOp[] = [
  { kind: "user" },
  { kind: "read" },
  { kind: "reply" },
  { kind: "quiet" },
  { kind: "ask", method: "session/request_permission", isIdReused: false },
  { kind: "answer", pick: 0, isAllowed: true },
  { kind: "quiet" },
];

test.each([
  ["one thought after the reply", ONE_THOUGHT_AFTER_THE_REPLY],
  ["an unrecorded call after the reply", AN_UNRECORDED_CALL_AFTER_THE_REPLY],
  ["a reply after a card answered at rest", A_REPLY_AFTER_A_CARD_AT_REST],
  ["a card answered at rest", A_CARD_ANSWERED_AT_REST],
])("%s: Desktop is told the turn ended within two settle waits", async (_name, ops) => {
  const found = await runQuietModel(ops);
  expect(found.broken).toEqual([]);
  expect(found.checked).toBeGreaterThan(0);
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

test(
  "over a fixed draw, the generator reaches the invariant often: a reply, every prompt read, no card open",
  async () => {
    const draws = fc.sample(fc.array(quietOpArb, { maxLength: MAX_OPS, size: "max" }), {
      seed: COVERAGE_SEED,
      numRuns: COVERAGE_RUNS,
    });
    let reached = 0;
    for (const ops of draws) {
      if ((await runQuietModel(ops)).checked > 0) {
        reached += 1;
      }
    }
    expect(reached).toBeGreaterThanOrEqual(COVERAGE_RUNS / COVERAGE_SHARE);
  },
  TIMEOUT_MS,
);

/**
 * Runs the property over drawn sessions, with `agy`'s transcript watched or not; a find is thrown with how to replay
 * it. Says how many sessions were run.
 */
async function checkQuiescence(hasTranscript: boolean): Promise<number> {
  const details = await fc.check(
    fc.asyncProperty(fc.array(quietOpArb, { maxLength: MAX_OPS, size: "max" }), async (ops) => {
      const { broken } = await runQuietModel(ops, hasTranscript);
      if (broken.length > 0) {
        throw new Error(broken.join("; "));
      }
    }),
    { numRuns: RUNS, seed: SEED, interruptAfterTimeLimit: BUDGET_MS, timeout: RUN_TIMEOUT_MS },
  );
  if (details.failed) {
    const report = fc.defaultReportMessage(details) ?? "";
    const replay = `ACP_QUIET_SEED=${details.seed} bun test ${THIS_FILE}`;
    throw new Error(`${report}\n${String(details.errorInstance)}\n\nReplay: ${replay}`);
  }
  return details.numRuns;
}

test(
  `over any session, a reply nothing but ACP and settled cards follow ends the turn within two settle waits (ACP_QUIET_SEED=${SEED})`,
  async () => {
    expect(await checkQuiescence(true)).toBeGreaterThanOrEqual(MIN_RUNS);
  },
  TIMEOUT_MS,
);

test(
  `over any session with no transcript watched, Desktop is idle once agy holds no prompt and no card is open (ACP_QUIET_SEED=${SEED})`,
  async () => {
    expect(await checkQuiescence(false)).toBeGreaterThanOrEqual(MIN_RUNS);
  },
  TIMEOUT_MS,
);
