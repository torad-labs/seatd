import { expect, test } from "bun:test";
import {
  ATTEMPT,
  ATTEMPT_STEP,
  agyStreams,
  agyWrites,
  BLOCKED,
  BLOCKED_AND_CUT,
  EMPTY,
  END_TURN,
  endSession,
  framed,
  LONG_RETRY_WAIT_MS,
  MODEL_ERROR,
  messagesOf,
  note,
  OPENING,
  PAST_A_REPLYS_WAITS_MS,
  PAST_THE_LONG_WAIT_MS,
  REPLY_STEP,
  REPLY_THAT_STOOD,
  RETRY_NOTE_STEP,
  replyStep,
  resultsOf,
  SHORT_RETRY_WAIT_MS,
  STOOD,
  startWaitingToSend,
  startWorld,
  TOO_LONG,
  TRIES_AGAIN,
  toolStep,
} from "./_acp-discard-scene.ts";
import { agyReads, promptCalls, type SteerWorld, sessionStates, wasDrawn } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import { parseWakeupStepsFromChunk } from "./acp-wakeup.policy.ts";

/*
 * `agy` sometimes throws an attempt at its reply away: the attempt was blocked by a content filter, ran past the
 * output limit, or held nothing at all. Only the reply that stood is `agy`'s reply: the session says working from
 * the message to that reply, with no rest in between. `agy` usually says it tries again, but that is no promise, so
 * a turn in which it then stays silent longer than it ever is between two tries is over.
 */

test("of agy's reply steps, only one it marked failed or left empty is an attempt it threw away", () => {
  const cancelled = replyStep(ATTEMPT_STEP, "CANCELED", [["thinking", "Stopped by the person."]]);
  const thoughtOnly = replyStep(ATTEMPT_STEP, "DONE", [["thinking", "Nothing more to do."]]);
  const read = [BLOCKED, TOO_LONG, EMPTY, cancelled, thoughtOnly, REPLY_THAT_STOOD, TRIES_AGAIN].map(
    (record) => parseWakeupStepsFromChunk(JSON.stringify(record))[0],
  );
  expect(read.map((step) => step?.kind === "planner" && step.isDiscarded === true)).toEqual([
    true,
    true,
    true,
    false,
    false,
    false,
    false,
  ]);
  expect(read.at(-1)).toEqual({ kind: "retry_note", stepIndex: RETRY_NOTE_STEP });
});

test.each([
  ["blocked by a content filter", BLOCKED],
  ["cut off at the output limit", TOO_LONG],
  ["that held nothing at all", EMPTY],
])(
  "an attempt %s does not end the turn: the session works until the reply that stood",
  async (_why, attempt) => {
    const world = await startWorld();

    agyWrites(world, [attempt, TRIES_AGAIN]);
    await Bun.sleep(PAST_A_REPLYS_WAITS_MS);
    expect(resultsOf(world)).toHaveLength(0);
    expect(sessionStates(world)).toEqual(["running"]);

    await agyStreams(world, "agent_message_chunk", STOOD);
    agyWrites(world, [REPLY_THAT_STOOD]);
    await waitUntil(() => resultsOf(world).length === 1);
    await endSession(world);
    expect(sessionStates(world)).toEqual(["running", "idle"]);
  },
);

test("the attempt thrown away is a message of its own, and the reply that stood is drawn whole and once", async () => {
  const world = await startWorld();
  await agyStreams(world, "agent_message_chunk", ATTEMPT);
  agyWrites(world, [BLOCKED, TRIES_AGAIN]);

  // agy has streamed the start of the new attempt when its step is read, and the turn ends on the step.
  await agyStreams(world, "agent_message_chunk", "One\nTwo");
  agyWrites(world, [REPLY_THAT_STOOD]);
  await waitUntil(() => resultsOf(world).length === 1);
  await endSession(world);

  const [first, ...rest] = messagesOf(world);
  expect(first).toBe(`${OPENING}${ATTEMPT}`);
  expect(rest.join("")).toBe(STOOD);
});

test.each([
  ["with its text whole", BLOCKED, ATTEMPT],
  ["whose long text agy cut short", BLOCKED_AND_CUT, ATTEMPT],
  ["that had no text of its own", TOO_LONG, ""],
  ["whose text agy cut short and never streamed", BLOCKED_AND_CUT, ""],
])(
  "a reply streamed whole before the step of an attempt %s is read is not drawn twice",
  async (_why, attempt, streamed) => {
    const world = await startWorld();
    if (streamed.length > 0) {
      await agyStreams(world, "agent_message_chunk", streamed);
    }
    await agyStreams(world, "agent_message_chunk", STOOD);

    agyWrites(world, [attempt, TRIES_AGAIN, REPLY_THAT_STOOD]);
    await waitUntil(() => resultsOf(world).length === 1);
    await endSession(world);
    expect(messagesOf(world).join("")).toBe(`${OPENING}${streamed}${STOOD}`);
  },
);

test.each([
  ["with its text whole", BLOCKED],
  ["whose long text agy cut short", BLOCKED_AND_CUT],
])(
  "a reply agy streamed in part before the step of an attempt %s is read is finished from its own step",
  async (_why, attempt) => {
    const world = await startWorld();
    await agyStreams(world, "agent_message_chunk", ATTEMPT);
    await agyStreams(world, "agent_message_chunk", "One\nTwo");

    agyWrites(world, [attempt, TRIES_AGAIN, REPLY_THAT_STOOD]);
    await waitUntil(() => resultsOf(world).length === 1);
    await endSession(world);
    expect(messagesOf(world).join("")).toBe(`${OPENING}${ATTEMPT}${STOOD}`);
  },
);

test("a new try that opens with the attempt's own words is still finished from its step", async () => {
  const world = await startWorld();
  const reply = `${ATTEMPT}\nfour`;
  await agyStreams(world, "agent_message_chunk", ATTEMPT);
  await agyStreams(world, "agent_message_chunk", `${ATTEMPT}\nfo`);

  agyWrites(world, [BLOCKED, TRIES_AGAIN, replyStep(REPLY_STEP, "DONE", [["content", reply]])]);
  await waitUntil(() => resultsOf(world).length === 1);
  await endSession(world);
  expect(messagesOf(world).join("")).toBe(`${OPENING}${ATTEMPT}${reply}`);
});

test.each([
  ["writes nothing more", [BLOCKED]],
  ["says it tries again and then gives up", [BLOCKED, TRIES_AGAIN]],
])(
  "an attempt thrown away after which agy %s ends the turn once agy has been silent too long",
  async (_how, records) => {
    const world = await startWorld(SHORT_RETRY_WAIT_MS);
    await agyStreams(world, "agent_message_chunk", ATTEMPT);

    agyWrites(world, records);
    await waitUntil(() => resultsOf(world).length === 1);
    await endSession(world);
    expect(sessionStates(world)).toEqual(["running", "idle"]);
  },
);

test.each([
  ["runs a tool", async (world: SteerWorld): Promise<void> => agyWrites(world, [toolStep(REPLY_STEP)])],
  [
    "thinks",
    async (world: SteerWorld): Promise<void> =>
      await agyStreams(world, "agent_thought_chunk", "Shorter this time."),
  ],
])(
  "a new try in which agy %s is agy at work: the wait for it to try again is over, however long the work takes",
  async (_how, agyWorks) => {
    const world = await startWorld(SHORT_RETRY_WAIT_MS);
    await agyStreams(world, "agent_message_chunk", ATTEMPT);
    agyWrites(world, [BLOCKED, TRIES_AGAIN]);

    await agyWorks(world);
    await Bun.sleep(PAST_A_REPLYS_WAITS_MS);
    expect(resultsOf(world)).toHaveLength(0);
    expect(sessionStates(world)).toEqual(["running"]);
    await endSession(world);
  },
);

test("an attempt thrown away after a reply that stood keeps the turn open: agy went on past that reply", async () => {
  const world = await startWorld();
  await agyStreams(world, "agent_message_chunk", STOOD);

  const laterAttempt = replyStep(REPLY_STEP + 1, "ERROR", [["thinking", "The build reported; reading it."]]);
  agyWrites(world, [REPLY_THAT_STOOD, laterAttempt, note(REPLY_STEP + 2, MODEL_ERROR)]);
  await Bun.sleep(PAST_A_REPLYS_WAITS_MS);
  expect(resultsOf(world)).toHaveLength(0);
  expect(sessionStates(world)).toEqual(["running"]);
  await endSession(world);
});

test("a note agy writes after a reply that stood does not keep the turn open", async () => {
  const world = await startWorld();
  await agyStreams(world, "agent_message_chunk", STOOD);

  agyWrites(world, [REPLY_THAT_STOOD, note(REPLY_STEP + 1, MODEL_ERROR)]);
  await waitUntil(() => resultsOf(world).length === 1);
  await endSession(world);
  expect(sessionStates(world)).toEqual(["running", "idle"]);
});

test("an attempt agy threw away just before the person's message reached it does not end the person's turn", async () => {
  const world = await startWaitingToSend(LONG_RETRY_WAIT_MS);
  agyWrites(world, [BLOCKED, TRIES_AGAIN]);

  // The message reaches agy, which reads it and works on it without a word for longer than the wait.
  world.saveMessage();
  await waitUntil(() => promptCalls(world.agy).length === 1);
  agyReads(world, 1);
  await Bun.sleep(PAST_THE_LONG_WAIT_MS);
  expect(resultsOf(world)).toHaveLength(0);
  expect(sessionStates(world)).toEqual(["running"]);
  await endSession(world);
});

test("an attempt agy threw away while the session rested is no turn of its own and is not drawn", async () => {
  const world = await startWorld(SHORT_RETRY_WAIT_MS);
  world.firstPrompt.resolve(END_TURN);
  await waitUntil(() => resultsOf(world).length === 1);

  agyWrites(world, [BLOCKED, TRIES_AGAIN]);
  await Bun.sleep(PAST_A_REPLYS_WAITS_MS);
  await endSession(world);
  expect(sessionStates(world)).toEqual(["running", "idle"]);
  expect(wasDrawn(world, framed(ATTEMPT))).toBe(false);
});
