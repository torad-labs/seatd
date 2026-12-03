import { expect, test } from "bun:test";
import { updateEnvelope } from "./_acp-fake.ts";
import {
  createSteerableAgy,
  type SteerWorld,
  sessionStates,
  startTurn,
  wasDrawn,
} from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { parseWakeupStepsFromChunk } from "./acp-wakeup.policy.ts";

/*
 * `agy` sometimes throws an attempt at its reply away and tries again: the attempt was blocked by a content filter,
 * ran past the output limit, or held nothing at all. Its transcript keeps the attempt as a reply step marked failed
 * (or left empty), then a note that it tries again, then the reply that stood. Only that last one is `agy`'s reply:
 * the session says working from the message to the reply that stood, with no rest in between. Where `agy` writes no
 * such note, no reply is coming, and the turn ends after the short wait a reply's end is given. The records are
 * `agy`'s own shapes, as it wrote them on November 29, November 30 and December 3, 2026.
 */

const REPLY_SETTLE_MS = 25;
const QUIET_MS = 40;
const PAST_EVERY_WAIT_MS = 140;
const END_TURN: AcpAnswer = { kind: "result", result: { stopReason: "end_turn" } };
const ATTEMPT_STEP = 6;
const RETRY_NOTE_STEP = 7;
const REPLY_STEP = 8;

/** A reply step as `agy` writes it, with the fields the case gives it. */
function replyStep(
  stepIndex: number,
  status: string,
  fields: readonly (readonly [string, string])[],
): JsonRecord {
  return wireObject([
    ["step_index", stepIndex],
    ["source", "MODEL"],
    ["type", "PLANNER_RESPONSE"],
    ["status", status],
    ["model", "gemini-4-neon-high"],
    ...fields,
  ]);
}

/** What the scene's `agy` says as the turn opens, before any attempt. */
const OPENING = "Suite started.";
const ATTEMPT = "one\ntwo\nthree";
const BLOCKED = replyStep(ATTEMPT_STEP, "ERROR", [
  ["error", "response was blocked by content safety filters: The generated content was filtered."],
  ["content", ATTEMPT],
]);
const TOO_LONG = replyStep(ATTEMPT_STEP, "ERROR", [
  ["error", "response exceeded the output token limit"],
  ["thinking", "Listing every file in full."],
]);
const EMPTY = replyStep(ATTEMPT_STEP, "DONE", []);
const TRIES_AGAIN = wireObject([
  ["step_index", RETRY_NOTE_STEP],
  ["source", "SYSTEM"],
  ["type", "ERROR_MESSAGE"],
  ["status", "DONE"],
  ["error", "A response attempt was discarded.\nRetries remaining: 3"],
  ["content", "Error: A response attempt was discarded.\nRetries remaining: 3"],
]);
const STOOD = "One\nTwo\nThree";
const REPLY_THAT_STOOD = replyStep(REPLY_STEP, "DONE", [["content", STOOD]]);

/** `agy` writes the records to its transcript, and the bridge reads them. */
function agyWrites(world: SteerWorld, records: readonly JsonRecord[]): void {
  const chunk = records.map((record) => JSON.stringify(record)).join("\n");
  for (const step of parseWakeupStepsFromChunk(chunk)) {
    world.wakeup.emit(step);
  }
}

/** The text as it stands in a frame sent to Desktop: line ends and all. */
function framed(text: string): string {
  return JSON.stringify(text).slice(1, -1);
}

async function agyStreams(world: SteerWorld, kind: string, text: string): Promise<void> {
  world.agy.emit(updateEnvelope({ sessionUpdate: kind, content: { type: "text", text } }));
  await waitUntil(() => wasDrawn(world, framed(text)));
}

function resultsOf(world: SteerWorld): readonly JsonRecord[] {
  return world.harness.emitted.filter((line) => line.type === "result");
}

/** The text of each whole message Desktop was given, in order. */
function messagesOf(world: SteerWorld): readonly string[] {
  return world.harness.emitted
    .filter((line) => line.type === "assistant")
    .map((line) =>
      arrayField(recordField(line, "message"), "content")
        .filter(isJsonRecord)
        .map((block) => stringField(block, "text") ?? "")
        .join(""),
    );
}

/** A session whose first turn `agy` holds open, as it does while work of its own runs. */
async function startWorld(firstPrompt: PromiseWithResolvers<AcpAnswer>): Promise<SteerWorld> {
  const agy = createSteerableAgy(firstPrompt, () => END_TURN);
  return await startTurn(agy, {
    firstPrompt,
    canSteerTurns: true,
    replySettleMs: REPLY_SETTLE_MS,
    unsolicitedIdleMs: QUIET_MS,
  });
}

/** A session at rest in which `agy` then begins a turn of its own and streams an attempt at its reply. */
async function startOwnTurn(): Promise<SteerWorld> {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const world = await startWorld(firstPrompt);
  firstPrompt.resolve(END_TURN);
  await waitUntil(() => resultsOf(world).length === 1);
  await agyStreams(world, "agent_thought_chunk", "The build reported; reading it.");
  await agyStreams(world, "agent_message_chunk", ATTEMPT);
  return world;
}

async function endSession(world: SteerWorld): Promise<void> {
  world.firstPrompt.resolve(END_TURN);
  world.stdin.end();
  await world.running;
}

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
    const world = await startWorld(Promise.withResolvers<AcpAnswer>());

    agyWrites(world, [attempt, TRIES_AGAIN]);
    await Bun.sleep(PAST_EVERY_WAIT_MS);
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
  const world = await startWorld(Promise.withResolvers<AcpAnswer>());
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

test("a reply streamed whole before the thrown-away attempt's step is read is not drawn a second time", async () => {
  const world = await startWorld(Promise.withResolvers<AcpAnswer>());
  await agyStreams(world, "agent_message_chunk", ATTEMPT);
  await agyStreams(world, "agent_message_chunk", STOOD);

  agyWrites(world, [BLOCKED, TRIES_AGAIN, REPLY_THAT_STOOD]);
  await waitUntil(() => resultsOf(world).length === 1);
  await endSession(world);
  expect(messagesOf(world).join("")).toBe(`${OPENING}${ATTEMPT}${STOOD}`);
});

test("an attempt agy threw away and did not try again ends the turn after the wait a reply's end is given", async () => {
  const world = await startWorld(Promise.withResolvers<AcpAnswer>());
  await agyStreams(world, "agent_message_chunk", ATTEMPT);

  agyWrites(world, [BLOCKED]);
  await waitUntil(() => resultsOf(world).length === 1);
  await endSession(world);
  expect(sessionStates(world)).toEqual(["running", "idle"]);
});

test("in a turn agy began on its own, a try slower than the quiet a reply is given does not end the turn", async () => {
  const world = await startOwnTurn();
  agyWrites(world, [BLOCKED, TRIES_AGAIN]);
  await Bun.sleep(PAST_EVERY_WAIT_MS);
  expect(sessionStates(world)).toEqual(["running", "idle", "running"]);

  await agyStreams(world, "agent_message_chunk", STOOD);
  agyWrites(world, [REPLY_THAT_STOOD]);
  await waitUntil(() => sessionStates(world).at(-1) === "idle");
  await endSession(world);
  expect(sessionStates(world)).toEqual(["running", "idle", "running", "idle"]);
});

test("in a turn agy began on its own, an attempt it did not try again ends the turn, and the session rests", async () => {
  const world = await startOwnTurn();
  agyWrites(world, [BLOCKED]);
  await waitUntil(() => sessionStates(world).at(-1) === "idle");
  await endSession(world);
  expect(sessionStates(world)).toEqual(["running", "idle", "running", "idle"]);
});

test("an attempt agy threw away while the session rested is no turn of its own and is not drawn", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const world = await startWorld(firstPrompt);
  firstPrompt.resolve(END_TURN);
  await waitUntil(() => resultsOf(world).length === 1);

  agyWrites(world, [BLOCKED, TRIES_AGAIN]);
  await Bun.sleep(PAST_EVERY_WAIT_MS);
  await endSession(world);
  expect(sessionStates(world)).toEqual(["running", "idle"]);
  expect(wasDrawn(world, framed(ATTEMPT))).toBe(false);
});
