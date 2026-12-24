import { expect, test } from "bun:test";
import {
  ATTEMPT,
  ATTEMPT_STEP,
  agyStreams,
  agyWrites,
  BLOCKED,
  BLOCKED_AND_CUT,
  EMPTY,
  endSession,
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
import { agyReads, promptCalls, type SteerWorld, sessionStates } from "./_acp-steer-scene.ts";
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

test("a discarded attempt keeps the session running until a reply stands", async () => {
  const discarded = [
    ["blocked by a content filter", BLOCKED],
    ["cut off at the output limit", TOO_LONG],
    ["that held nothing at all", EMPTY],
  ] as const;
  for (const [reason, attempt] of discarded) {
    const world = await startWorld();

    agyWrites(world, [attempt, TRIES_AGAIN]);
    await Bun.sleep(PAST_A_REPLYS_WAITS_MS);
    expect(resultsOf(world), reason).toHaveLength(0);
    expect(sessionStates(world), reason).toEqual(["running"]);

    await agyStreams(world, "agent_message_chunk", STOOD);
    agyWrites(world, [REPLY_THAT_STOOD]);
    await waitUntil(() => resultsOf(world).length === 1);
    await endSession(world);
    expect(sessionStates(world), reason).toEqual(["running", "idle"]);
  }
});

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

test("a reply streamed ahead of a discard is finished from its own step without redrawing streamed text", async () => {
  const repeated = `${ATTEMPT}\nfour`;
  const attempts = [
    ["whole attempt", BLOCKED, ATTEMPT, STOOD, STOOD],
    ["cut attempt", BLOCKED_AND_CUT, ATTEMPT, STOOD, STOOD],
    ["no attempt text", TOO_LONG, "", STOOD, STOOD],
    ["cut and unstreamed", BLOCKED_AND_CUT, "", STOOD, STOOD],
    ["partial reply after whole attempt", BLOCKED, ATTEMPT, "One\nTwo", STOOD],
    ["partial reply after cut attempt", BLOCKED_AND_CUT, ATTEMPT, "One\nTwo", STOOD],
    ["attempt's own prefix", BLOCKED, ATTEMPT, `${ATTEMPT}\nfo`, repeated],
  ] as const;
  for (const [label, attempt, streamed, reply, final] of attempts) {
    const world = await startWorld();
    if (streamed.length > 0) {
      await agyStreams(world, "agent_message_chunk", streamed);
    }
    await agyStreams(world, "agent_message_chunk", reply);
    agyWrites(world, [attempt, TRIES_AGAIN, replyStep(REPLY_STEP, "DONE", [["content", final]])]);
    await waitUntil(() => resultsOf(world).length === 1);
    await endSession(world);
    expect(messagesOf(world).join(""), label).toBe(`${OPENING}${streamed}${final}`);
  }
});

test("silence after a discarded attempt ends the turn even when agy announced a retry", async () => {
  const attempts = [
    ["writes nothing more", [BLOCKED]],
    ["says it tries again and then gives up", [BLOCKED, TRIES_AGAIN]],
  ] as const;
  for (const [label, records] of attempts) {
    const world = await startWorld(SHORT_RETRY_WAIT_MS);
    await agyStreams(world, "agent_message_chunk", ATTEMPT);

    agyWrites(world, records);
    await waitUntil(() => resultsOf(world).length === 1);
    await endSession(world);
    expect(sessionStates(world), label).toEqual(["running", "idle"]);
  }
});

test("new work cancels the retry timer even without a reply", async () => {
  const work = [
    ["runs a tool", async (world: SteerWorld): Promise<void> => agyWrites(world, [toolStep(REPLY_STEP)])],
    [
      "thinks",
      async (world: SteerWorld): Promise<void> =>
        await agyStreams(world, "agent_thought_chunk", "Shorter this time."),
    ],
  ] as const;
  for (const [label, agyWorks] of work) {
    const world = await startWorld(SHORT_RETRY_WAIT_MS);
    await agyStreams(world, "agent_message_chunk", ATTEMPT);
    agyWrites(world, [BLOCKED, TRIES_AGAIN]);

    await agyWorks(world);
    await Bun.sleep(PAST_A_REPLYS_WAITS_MS);
    expect(resultsOf(world), label).toHaveLength(0);
    expect(sessionStates(world), label).toEqual(["running"]);
    await endSession(world);
  }
});

test("only a new attempt, not a retry note alone, keeps work open after a reply that stood", async () => {
  const later = replyStep(REPLY_STEP + 1, "ERROR", [["thinking", "The build reported; reading it."]]);
  const cases = [
    ["attempt", [later, note(REPLY_STEP + 2, MODEL_ERROR)], ["running"], 0],
    ["note alone", [note(REPLY_STEP + 1, MODEL_ERROR)], ["running", "idle"], 1],
  ] as const;
  for (const [label, records, states, count] of cases) {
    const world = await startWorld();
    await agyStreams(world, "agent_message_chunk", STOOD);
    agyWrites(world, [REPLY_THAT_STOOD, ...records]);
    if (count === 0) {
      await Bun.sleep(PAST_A_REPLYS_WAITS_MS);
    } else {
      await waitUntil(() => resultsOf(world).length === 1);
    }
    expect(resultsOf(world), label).toHaveLength(count);
    expect(sessionStates(world), label).toEqual(states);
    await endSession(world);
    expect(sessionStates(world), label).toEqual(["running", "idle"]);
  }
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
