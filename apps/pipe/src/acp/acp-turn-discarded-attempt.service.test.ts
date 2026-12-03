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
  MODEL_ERROR,
  messagesOf,
  note,
  OPENING,
  PAST_A_REPLYS_WAITS_MS,
  REPLY_STEP,
  REPLY_THAT_STOOD,
  RETRY_NOTE_STEP,
  replyStep,
  resultsOf,
  SHORT_RETRY_WAIT_MS,
  STOOD,
  startWorld,
  TOO_LONG,
  TRIES_AGAIN,
} from "./_acp-discard-scene.ts";
import { sessionStates, wasDrawn } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import { wireObject } from "./acp-json.policy.ts";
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

  // ACP has streamed the start of the new attempt when its step is read, and the turn ends on the step.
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

test("a new try that runs a tool is agy at work: the wait for it to try again is over, however long the tool runs", async () => {
  const world = await startWorld(SHORT_RETRY_WAIT_MS);
  await agyStreams(world, "agent_message_chunk", ATTEMPT);
  agyWrites(world, [BLOCKED, TRIES_AGAIN]);

  const toolStep = wireObject([
    ["step_index", REPLY_STEP],
    ["source", "MODEL"],
    ["type", "PLANNER_RESPONSE"],
    ["status", "DONE"],
    ["tool_calls", [{ name: "run_command", args: wireObject([["CommandLine", "bun test"]]) }]],
  ]);
  agyWrites(world, [toolStep]);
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
