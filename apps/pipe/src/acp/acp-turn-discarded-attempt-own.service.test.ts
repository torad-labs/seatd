import { expect, test } from "bun:test";
import {
  ATTEMPT,
  ATTEMPT_STEP,
  agyStreams,
  agyWrites,
  BLOCKED,
  END_TURN,
  endSession,
  MODEL_ERROR,
  messagesOf,
  note,
  PAST_A_REPLYS_WAITS_MS,
  REPLY_STEP,
  REPLY_THAT_STOOD,
  replyStep,
  resultsOf,
  SHORT_RETRY_WAIT_MS,
  STOOD,
  startOwnTurn,
  startWorld,
  stepsOf,
  TRIES_AGAIN,
  toolStep,
} from "./_acp-discard-scene.ts";
import { agyAtWork } from "./_acp-driver-tells.ts";
import { sessionStates } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";

/*
 * An attempt at a reply thrown away in a turn `agy` began on its own, as it does when a background task of its
 * reports back. No prompt's answer ends such a turn, so what ends it is `agy`'s reply, or `agy` staying silent
 * longer than it ever is between two tries: after a note that it tries again it may still give up.
 */

const OWN_TURN: readonly string[] = ["running", "idle", "running"];
const OWN_TURN_ENDED: readonly string[] = [...OWN_TURN, "idle"];

test.each([
  ["and said so", [BLOCKED, TRIES_AGAIN]],
  ["and said nothing yet", [BLOCKED]],
])(
  "an attempt thrown away %s is not given a reply's quiet: a slower new try does not end the turn agy began",
  async (_how, records) => {
    const world = await startOwnTurn();
    await agyStreams(world, "agent_message_chunk", ATTEMPT);
    agyWrites(world, records);
    await Bun.sleep(PAST_A_REPLYS_WAITS_MS);
    expect(sessionStates(world)).toEqual(OWN_TURN);

    await agyStreams(world, "agent_message_chunk", STOOD);
    agyWrites(world, [REPLY_THAT_STOOD]);
    await waitUntil(() => sessionStates(world).at(-1) === "idle");
    await endSession(world);
    expect(sessionStates(world)).toEqual(OWN_TURN_ENDED);
  },
);

test("the reply that stood is drawn beside the attempt agy threw away, each once", async () => {
  const world = await startOwnTurn();
  await agyStreams(world, "agent_message_chunk", ATTEMPT);

  await agyAtWork(world, "session")(...stepsOf(BLOCKED, TRIES_AGAIN, REPLY_THAT_STOOD));
  await waitUntil(() => sessionStates(world).at(-1) === "idle");
  await endSession(world);
  expect(messagesOf(world).slice(1)).toEqual([ATTEMPT, STOOD]);
});

test("a new try that runs a tool is agy at work, however long the tool runs", async () => {
  const world = await startWorld(SHORT_RETRY_WAIT_MS);
  world.firstPrompt.resolve(END_TURN);
  await waitUntil(() => resultsOf(world).length === 1);
  const works = agyAtWork(world, "session");
  await works(...stepsOf(toolStep(ATTEMPT_STEP - 2)));
  await waitUntil(() => sessionStates(world).at(-1) === "running");

  await works(...stepsOf(BLOCKED, TRIES_AGAIN, toolStep(REPLY_STEP)));
  await Bun.sleep(PAST_A_REPLYS_WAITS_MS);
  expect(sessionStates(world)).toEqual(OWN_TURN);

  await works(...stepsOf(replyStep(REPLY_STEP + 2, "DONE", [["content", STOOD]])));
  await waitUntil(() => sessionStates(world).at(-1) === "idle");
  await endSession(world);
  expect(sessionStates(world)).toEqual(OWN_TURN_ENDED);
});

test.each([
  ["writes nothing more", [BLOCKED]],
  ["says it tries again and then gives up", [BLOCKED, TRIES_AGAIN]],
  [
    "tries again, fails on the model's errors and gives up",
    [BLOCKED, TRIES_AGAIN, note(REPLY_STEP, MODEL_ERROR)],
  ],
])("an attempt after which agy %s ends the turn agy began, and the session rests", async (_how, records) => {
  const world = await startOwnTurn(SHORT_RETRY_WAIT_MS);
  await agyStreams(world, "agent_message_chunk", ATTEMPT);

  agyWrites(world, records);
  await waitUntil(() => sessionStates(world).at(-1) === "idle");
  await endSession(world);
  expect(sessionStates(world)).toEqual(OWN_TURN_ENDED);
});

test("a turn agy began ends when the model's errors are the last thing agy writes", async () => {
  const world = await startOwnTurn(SHORT_RETRY_WAIT_MS);

  agyWrites(world, [note(ATTEMPT_STEP, MODEL_ERROR)]);
  await waitUntil(() => sessionStates(world).at(-1) === "idle");
  await endSession(world);
  expect(sessionStates(world)).toEqual(OWN_TURN_ENDED);
});
