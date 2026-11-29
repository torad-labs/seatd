import { expect, test } from "bun:test";
import {
  agyReads,
  backgroundTheSuite,
  countOf,
  createSteerableAgy,
  PEER_ORIGIN,
  PERMISSION_REFUSAL,
  promptCalls,
  type SteerWorld,
  startTurn,
  UNEXPLAINED_ERROR,
  UNSTEERED_WAIT_MS,
} from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, WakeupTranscriptStep } from "./acp.types.ts";

/*
 * A turn ends at `agy`'s reply once `agy` has read every prompt the turn still waits on. A steered peer message
 * whose request `agy` failed is no longer one of those from that moment, whatever is still to be learned of the
 * message itself. Otherwise the turn keeps spinning at Desktop while `agy` has long replied, and what is queued
 * behind it waits for background work that can run for minutes.
 *
 * And it must not end there sooner: a turn that ends before `agy` read a message of it leaves that message to a
 * request nothing watches any more. So a read counts for the prompt it is the read of, and one that names no prompt
 * counts for the oldest `agy` may still read, a message whose request failed without `agy` saying it never took it
 * among them.
 */

const END: AcpAnswer = { kind: "result", result: { stopReason: "end_turn" } };
const SECOND = 2;
const THIRD = 3;
const FOURTH = 4;
const REPLY_SETTLE_MS = 5;
/** Where `agy` cuts the read of a message in these tests. */
const CUT_AT = 8;

function results(world: SteerWorld): number {
  return countOf(world.harness.emitted, (line) => line.type === "result");
}

function reply(content: string): WakeupTranscriptStep {
  return { kind: "planner", thinking: "", content, toolCalls: [], usage: undefined };
}

/** `agy`'s read of a message as it writes a long one's: cut short, so it names no message. */
function cutReadOf(words: string): WakeupTranscriptStep {
  return { kind: "user_input", content: `<USER_REQUEST>\n${words.slice(0, CUT_AT)}`, isTruncated: true };
}

function pushPeer(world: SteerWorld, uuid: string, content: string): void {
  world.stdin.push({
    type: "user",
    uuid,
    origin: PEER_ORIGIN,
    message: { role: "user", content },
  });
}

test("a peer message whose request failed is given again at agy's next reply, without waiting for the background work to end", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const steered = Promise.withResolvers<AcpAnswer>();
  const again = Promise.withResolvers<AcpAnswer>();
  const asked = [steered, again] as const;
  const agy = createSteerableAgy(firstPrompt, (index) => asked[index - SECOND]?.promise ?? END);
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });
  pushPeer(world, "t-1", "First peer");
  await waitUntil(() => promptCalls(agy).length === SECOND);
  steered.resolve(UNEXPLAINED_ERROR);
  await Bun.sleep(UNSTEERED_WAIT_MS);
  backgroundTheSuite(world);
  try {
    await waitUntil(() => promptCalls(agy).length === THIRD, "the message given again at the reply");
  } finally {
    again.resolve(END);
    firstPrompt.resolve(END);
    world.stdin.end();
    await world.running;
  }

  expect(JSON.stringify(promptCalls(agy)[THIRD - 1]?.prompt)).toContain("First peer");
});

test("a peer message given again after its request failed is waited on once: the turn ends at agy's reply once agy read it", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const steered = Promise.withResolvers<AcpAnswer>();
  const again = Promise.withResolvers<AcpAnswer>();
  const asked = [steered, again] as const;
  const agy = createSteerableAgy(firstPrompt, (index) => asked[index - SECOND]?.promise ?? END);
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });
  pushPeer(world, "t-1", "First peer");
  await waitUntil(() => promptCalls(agy).length === SECOND);
  steered.resolve(UNEXPLAINED_ERROR);
  await Bun.sleep(UNSTEERED_WAIT_MS);
  backgroundTheSuite(world);
  let resultsBeforeItsRead = -1;
  let resultsAfterItsRead = -1;
  try {
    await waitUntil(() => promptCalls(agy).length === THIRD, "the message given again at the reply");
    await Bun.sleep(UNSTEERED_WAIT_MS);
    resultsBeforeItsRead = results(world);
    agyReads(world, THIRD);
    world.wakeup.emit(reply("Noted."));
    await waitUntil(() => results(world) === 1, "the turn's end at agy's reply");
    resultsAfterItsRead = results(world);
  } finally {
    again.resolve(END);
    firstPrompt.resolve(END);
    world.stdin.end();
    await world.running;
  }

  expect(resultsBeforeItsRead).toBe(0);
  expect(resultsAfterItsRead).toBe(1);
});

test("a read counts for the message it is the read of: one agy turned away, with a later one read first, does not leave the turn unable to end at agy's reply", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const turnedAway = Promise.withResolvers<AcpAnswer>();
  const held = Promise.withResolvers<AcpAnswer>();
  const agy = createSteerableAgy(firstPrompt, (index) => {
    if (index === SECOND) {
      return turnedAway.promise;
    }
    return held.promise;
  });
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });
  pushPeer(world, "t-1", "First peer");
  await waitUntil(() => promptCalls(agy).length === SECOND);
  pushPeer(world, "t-2", "Second peer");
  await waitUntil(() => promptCalls(agy).length === THIRD);
  // agy reads the later message; its refusal of the earlier one is still on its way.
  agyReads(world, THIRD);
  turnedAway.resolve(PERMISSION_REFUSAL);
  await Bun.sleep(UNSTEERED_WAIT_MS);
  // At its reply the earlier message is given again; agy reads it and replies once more.
  backgroundTheSuite(world);
  await waitUntil(() => promptCalls(agy).length === FOURTH, "the earlier message given again");
  agyReads(world, FOURTH);
  world.wakeup.emit(reply("Both noted."));
  let resultsAtTheReply = 0;
  try {
    await waitUntil(() => results(world) === 1, "the turn's end at agy's reply");
    resultsAtTheReply = results(world);
  } finally {
    held.resolve(END);
    firstPrompt.resolve(END);
    world.stdin.end();
    await world.running;
  }

  expect(resultsAtTheReply).toBe(1);
});

test("a read that names no message counts for a later message once agy has said it never took an earlier one, so the turn can end at agy's reply", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const turnedAway = Promise.withResolvers<AcpAnswer>();
  const held = Promise.withResolvers<AcpAnswer>();
  const agy = createSteerableAgy(firstPrompt, (index) => {
    if (index === SECOND) {
      return turnedAway.promise;
    }
    return held.promise;
  });
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });
  pushPeer(world, "t-1", "First peer");
  await waitUntil(() => promptCalls(agy).length === SECOND);
  pushPeer(world, "t-2", "Second peer");
  await waitUntil(() => promptCalls(agy).length === THIRD);
  turnedAway.resolve(PERMISSION_REFUSAL);
  await Bun.sleep(UNSTEERED_WAIT_MS);
  // agy reads the later message, in a step it cut short, which names no message.
  world.wakeup.emit(cutReadOf("Second peer"));
  // At its reply the earlier message is given again; agy reads it and replies once more.
  backgroundTheSuite(world);
  let resultsAtTheReply = 0;
  try {
    await waitUntil(() => promptCalls(agy).length === FOURTH, "the earlier message given again");
    agyReads(world, FOURTH);
    world.wakeup.emit(reply("Both noted."));
    await waitUntil(() => results(world) === 1, "the turn's end at agy's reply");
    resultsAtTheReply = results(world);
  } finally {
    held.resolve(END);
    firstPrompt.resolve(END);
    world.stdin.end();
    await world.running;
  }

  expect(resultsAtTheReply).toBe(1);
});

test("a read that names no message counts for one whose request failed unexplained before a later one, so the turn does not end at agy's reply while agy has yet to read the later one", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const failed = Promise.withResolvers<AcpAnswer>();
  const later = Promise.withResolvers<AcpAnswer>();
  const again = Promise.withResolvers<AcpAnswer>();
  const asked = [failed, later, again] as const;
  const agy = createSteerableAgy(firstPrompt, (index) => asked[index - SECOND]?.promise ?? END);
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });
  pushPeer(world, "t-1", "First peer");
  await waitUntil(() => promptCalls(agy).length === SECOND);
  pushPeer(world, "t-2", "Second peer");
  await waitUntil(() => promptCalls(agy).length === THIRD);
  failed.resolve(UNEXPLAINED_ERROR);
  await Bun.sleep(UNSTEERED_WAIT_MS);
  // agy read the first message after all, in a step it cut short, which names no message.
  world.wakeup.emit(cutReadOf("First peer"));
  backgroundTheSuite(world);
  await Bun.sleep(UNSTEERED_WAIT_MS);
  const resultsBeforeItsRead = results(world);
  // agy reads the later peer message and the retry of the first, then replies again.
  agyReads(world, THIRD);
  await waitUntil(() => promptCalls(agy).length === FOURTH, "the failed peer retried");
  agyReads(world, FOURTH);
  world.wakeup.emit(reply("Both noted."));
  let resultsAfterItsRead = 0;
  try {
    await waitUntil(() => results(world) === 1, "the turn's end at agy's reply");
    resultsAfterItsRead = results(world);
  } finally {
    again.resolve(END);
    later.resolve(END);
    firstPrompt.resolve(END);
    world.stdin.end();
    await world.running;
  }

  expect(resultsBeforeItsRead).toBe(0);
  expect(resultsAfterItsRead).toBe(1);
});

test("a read of an earlier turn's message, written late, is not counted as the running turn's: the turn does not end at agy's reply before agy read its own message", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const second = Promise.withResolvers<AcpAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => second.promise);
  const world = await startTurn(agy, {
    firstPrompt,
    canSteerTurns: true,
    canSeeReads: false,
    replySettleMs: REPLY_SETTLE_MS,
  });
  firstPrompt.resolve(END);
  await waitUntil(() => results(world) === 1, "the first turn's end");
  world.stdin.push({ type: "user", uuid: "t-2", message: { role: "user", content: "Second typed" } });
  await waitUntil(() => promptCalls(agy).length === SECOND);
  // The first turn's read reaches the transcript only now.
  agyReads(world, 1);
  world.wakeup.emit(reply("Looking."));
  await Bun.sleep(UNSTEERED_WAIT_MS);
  const resultsBeforeItsRead = results(world);
  agyReads(world, SECOND);
  world.wakeup.emit(reply("Done."));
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

test("an askQuestionInChat GENERIC tool_result carrying A1 marks the turn's prompt read so a backgrounded turn ends at its reply", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const second = Promise.withResolvers<AcpAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => second.promise);
  const world = await startTurn(agy, {
    firstPrompt,
    canSteerTurns: true,
    canSeeReads: false,
    replySettleMs: REPLY_SETTLE_MS,
  });
  agyReads(world, 1);
  firstPrompt.resolve(END);
  await waitUntil(() => results(world) === 1, "the first turn's end");
  world.stdin.push({ type: "user", uuid: "t-chat", message: { role: "user", content: "AC Comp first" } });
  await waitUntil(() => promptCalls(agy).length === SECOND);
  world.wakeup.emit({
    kind: "tool_result",
    status: "DONE",
    content: "User responded to your questions:\nQ1: Approach?\nA1: AC Comp first",
    backgroundTaskId: undefined,
    backgroundDescription: undefined,
  });
  world.wakeup.emit(reply("Launching direction board."));
  try {
    await waitUntil(() => results(world) === SECOND, "chat-fallback answer ended turn at reply");
  } finally {
    second.resolve(END);
    world.stdin.end();
    await world.running;
  }

  expect(results(world)).toBe(SECOND);
});
