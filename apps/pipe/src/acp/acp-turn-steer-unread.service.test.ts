import { expect, test } from "bun:test";
import {
  agyReads,
  backgroundTheSuite,
  countOf,
  createSteerableAgy,
  PEER_ORIGIN,
  promptCalls,
  type SteerWorld,
  startTurn,
  UNSTEERED_WAIT_MS,
} from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, WakeupTranscriptStep } from "./acp.types.ts";

/*
 * A turn ends at `agy`'s reply once `agy` has read every message the turn still waits on, and not sooner: one that
 * ended before `agy` read a message of it would leave that message to a turn nothing watches any more. So a read counts
 * for the message it is the read of, and one that names no message counts for the oldest `agy` has yet to read.
 */

const END: AgentAnswer = { kind: "result", result: { stopReason: "end_turn" } };
const SECOND = 2;
const THIRD = 3;
const REPLY_SETTLE_MS = 5;

function results(world: SteerWorld): number {
  return countOf(world.harness.emitted, (line) => line.type === "result");
}

function reply(content: string): WakeupTranscriptStep {
  return { kind: "planner", thinking: "", content, toolCalls: [], usage: undefined };
}

/**
 * `agy`'s read of a message written in a shape the bridge does not know, without its request marks, so it names no
 * message. (A read it cut short names the message its text starts, `withCutRead`.)
 */
function unnamedReadOf(words: string): WakeupTranscriptStep {
  return { kind: "user_input", content: words };
}

function pushPeer(world: SteerWorld, uuid: string, content: string): void {
  world.stdin.push({
    type: "user",
    uuid,
    origin: PEER_ORIGIN,
    message: { role: "user", content },
  });
}

test("a turn does not end at agy's reply while agy has yet to read a message given in it", async () => {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => END);
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });
  pushPeer(world, "t-1", "First peer");
  await waitUntil(() => promptCalls(agy).length === SECOND);
  pushPeer(world, "t-2", "Second peer");
  await waitUntil(() => promptCalls(agy).length === THIRD);
  // agy read the first message, in a step that names no message.
  world.wakeup.emit(unnamedReadOf("First peer"));
  backgroundTheSuite(world);
  await Bun.sleep(UNSTEERED_WAIT_MS);
  const resultsBeforeItsRead = results(world);
  agyReads(world, THIRD);
  world.wakeup.emit(reply("Both noted."));
  let resultsAfterItsRead = 0;
  try {
    await waitUntil(() => results(world) === 1, "the turn's end at agy's reply");
    resultsAfterItsRead = results(world);
  } finally {
    firstPrompt.resolve(END);
    world.stdin.end();
    await world.running;
  }

  expect(resultsBeforeItsRead).toBe(0);
  expect(resultsAfterItsRead).toBe(1);
});

test("a peer message given again after its turn failed is waited on once: its turn ends at agy's reply once agy read it", async () => {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const again = Promise.withResolvers<AgentAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => again.promise);
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });
  pushPeer(world, "t-1", "First peer");
  await waitUntil(() => promptCalls(agy).length === SECOND);
  firstPrompt.resolve({ kind: "refused", message: "Internal error" });
  await waitUntil(() => promptCalls(agy).length === THIRD, "the message given again");
  backgroundTheSuite(world);
  await Bun.sleep(UNSTEERED_WAIT_MS);
  const resultsBeforeItsRead = results(world);
  agyReads(world, THIRD);
  world.wakeup.emit(reply("Noted."));
  let resultsAfterItsRead = 0;
  try {
    await waitUntil(() => results(world) === SECOND, "the turn's end at agy's reply");
    resultsAfterItsRead = results(world);
  } finally {
    again.resolve(END);
    world.stdin.end();
    await world.running;
  }

  expect(JSON.stringify(promptCalls(agy)[THIRD - 1]?.prompt)).toContain("First peer");
  expect(resultsBeforeItsRead).toBe(1);
  expect(resultsAfterItsRead).toBe(SECOND);
});

test("a prior turn’s late read cannot end a chat answer’s turn; its own askQuestionInChat A1 can", async () => {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const second = Promise.withResolvers<AgentAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => second.promise);
  const world = await startTurn(agy, {
    firstPrompt,
    canSteerTurns: true,
    canSeeReads: false,
    replySettleMs: REPLY_SETTLE_MS,
  });
  firstPrompt.resolve(END);
  await waitUntil(() => results(world) === 1, "the first turn's end");
  world.stdin.push({ type: "user", uuid: "t-chat", message: { role: "user", content: "AC Comp first" } });
  await waitUntil(() => promptCalls(agy).length === SECOND);
  // The first turn's read reaches the transcript only now.
  agyReads(world, 1);
  world.wakeup.emit(reply("Looking."));
  await Bun.sleep(UNSTEERED_WAIT_MS);
  const resultsBeforeItsRead = results(world);
  world.wakeup.emit({
    kind: "tool_result",
    status: "DONE",
    content: "User responded to your questions:\nQ1: Approach?\nA1: AC Comp first",
    backgroundTaskId: undefined,
    backgroundDescription: undefined,
  });
  world.wakeup.emit(reply("Launching direction board."));
  let resultsAfterItsRead = 0;
  try {
    await waitUntil(() => results(world) === SECOND, "the second turn's end at agy's reply");
    resultsAfterItsRead = results(world);
  } finally {
    second.resolve(END);
    world.stdin.end();
    await world.running;
  }

  expect(resultsBeforeItsRead).toBe(1);
  expect(resultsAfterItsRead).toBe(SECOND);
});
