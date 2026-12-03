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
import { wireObject } from "./acp-json.policy.ts";
import { parseWakeupStepsFromChunk } from "./acp-wakeup.policy.ts";

/*
 * `agy` sometimes throws an attempt at its reply away and tries again: the attempt was blocked by a content filter,
 * ran past the output limit, or held nothing at all. Its transcript keeps the attempt as a reply step marked failed
 * (or left empty), then says why, then holds the reply that stood. Only that last one is `agy`'s reply: the session
 * says working from the message to the reply that stood, with no rest in between. The records are `agy`'s own
 * shapes, as it wrote them on December 3, November 29 and December 3, 2026.
 */

const REPLY_SETTLE_MS = 25;
const PAST_SETTLE_MS = 75;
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

const BLOCKED = replyStep(ATTEMPT_STEP, "ERROR", [
  ["error", "response was blocked by content safety filters: The generated content was filtered."],
  ["content", "one\ntwo\nthree"],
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

/** True when Desktop was sent the text, as it stands in the frames: line ends and all. */
function wasSaid(world: SteerWorld, text: string): boolean {
  return wasDrawn(world, JSON.stringify(text).slice(1, -1));
}

async function agyStreams(world: SteerWorld, kind: string, text: string): Promise<void> {
  world.agy.emit(updateEnvelope({ sessionUpdate: kind, content: { type: "text", text } }));
  await waitUntil(() => wasSaid(world, text));
}

function resultsOf(world: SteerWorld): readonly JsonRecord[] {
  return world.harness.emitted.filter((line) => line.type === "result");
}

async function startWorld(firstPrompt: PromiseWithResolvers<AcpAnswer>): Promise<SteerWorld> {
  const agy = createSteerableAgy(firstPrompt, () => END_TURN);
  return await startTurn(agy, { firstPrompt, canSteerTurns: true, replySettleMs: REPLY_SETTLE_MS });
}

test.each([
  ["blocked by a content filter", BLOCKED],
  ["cut off at the output limit", TOO_LONG],
  ["that held nothing at all", EMPTY],
])(
  "an attempt %s does not end the turn: the session works until the reply that stood",
  async (_why, attempt) => {
    const firstPrompt = Promise.withResolvers<AcpAnswer>();
    const world = await startWorld(firstPrompt);

    agyWrites(world, [attempt, TRIES_AGAIN]);
    await Bun.sleep(PAST_SETTLE_MS);
    expect(resultsOf(world)).toHaveLength(0);
    expect(sessionStates(world)).toEqual(["running"]);

    await agyStreams(world, "agent_message_chunk", STOOD);
    agyWrites(world, [REPLY_THAT_STOOD]);
    firstPrompt.resolve(END_TURN);
    await waitUntil(() => resultsOf(world).length === 1);
    world.stdin.end();
    await world.running;
    expect(sessionStates(world)).toEqual(["running", "idle"]);
  },
);

test("the reply that stood is drawn whole after an attempt agy threw away, though ACP streamed only part of it", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const world = await startWorld(firstPrompt);
  await agyStreams(world, "agent_message_chunk", "one\ntwo\nthree");
  agyWrites(world, [BLOCKED, TRIES_AGAIN]);

  // ACP has streamed the start of the new attempt when its step is read, and the turn ends on the step.
  await agyStreams(world, "agent_message_chunk", "One\nTwo");
  agyWrites(world, [REPLY_THAT_STOOD]);
  await waitUntil(() => resultsOf(world).length === 1);
  firstPrompt.resolve(END_TURN);
  world.stdin.end();
  await world.running;

  expect(wasSaid(world, "\nThree")).toBe(true);
  expect(sessionStates(world)).toEqual(["running", "idle"]);
});

test("an attempt thrown away in a turn agy began on its own does not end that turn", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const world = await startWorld(firstPrompt);
  firstPrompt.resolve(END_TURN);
  await waitUntil(() => resultsOf(world).length === 1);

  await agyStreams(world, "agent_thought_chunk", "The build reported; reading it.");
  await agyStreams(world, "agent_message_chunk", "one\ntwo\nthree");
  agyWrites(world, [BLOCKED, TRIES_AGAIN]);
  await Bun.sleep(PAST_SETTLE_MS);
  expect(sessionStates(world)).toEqual(["running", "idle", "running"]);

  await agyStreams(world, "agent_message_chunk", STOOD);
  agyWrites(world, [REPLY_THAT_STOOD]);
  await waitUntil(() => sessionStates(world).at(-1) === "idle");
  world.stdin.end();
  await world.running;
  expect(sessionStates(world)).toEqual(["running", "idle", "running", "idle"]);
});

test("an attempt agy threw away while the session rested is no turn of its own and is not drawn", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const world = await startWorld(firstPrompt);
  firstPrompt.resolve(END_TURN);
  await waitUntil(() => resultsOf(world).length === 1);

  agyWrites(world, [BLOCKED, TRIES_AGAIN]);
  await Bun.sleep(PAST_SETTLE_MS);
  world.stdin.end();
  await world.running;
  expect(sessionStates(world)).toEqual(["running", "idle"]);
  expect(wasSaid(world, "one\ntwo\nthree")).toBe(false);
});
