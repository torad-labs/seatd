import { expect, test } from "bun:test";
import { replied, resultsOf } from "./_acp-background-turn-scene.ts";
import { closeTurn, openTurn, settled } from "./_acp-background-turn-world.ts";
import { controlLine, findControlReply } from "./_acp-fake.ts";
import { updateOf } from "./_acp-fake-connection.ts";
import { END_TURN } from "./_acp-model-answers.ts";
import {
  agyReads,
  createSteerableAgy,
  promptCalls,
  type SteerWorld,
  startTurn,
  wasDrawn,
} from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord } from "./acp.types.ts";

/*
 * A person's message Desktop holds while the turn runs (`set_message_waiting`). Desktop's own code says waiting true
 * when it starts to hold a typed message, then writes that message to the translator (its held steers flushed, its
 * queue drained) or says waiting false when the person takes it back. While it holds one, `agy`'s reply ends the turn
 * at once, so the message goes in. The flag clears on waiting false and on the next typed line Desktop writes; a line
 * from seatd's inbox or one with an origin of its own is not the held message and leaves it waiting.
 */

/** Past any test here: a turn that ends ended without waiting for the reply to settle. */
const NEVER_SETTLES_MS = 600_000;

/** Desktop says whether a person's message waits, and has its answer. */
async function messageWaits(world: SteerWorld, id: string, isWaiting: boolean): Promise<void> {
  world.stdin.push(controlLine(id, { subtype: "set_message_waiting", waiting: isWaiting }));
  await waitUntil(() => findControlReply(world.harness.emitted, id) !== undefined, `${id} answered`);
}

/** A turn whose first prompt `agy` holds, and a second it is given by a steer and holds too until `second` ends. */
async function steeredTurn(second: PromiseWithResolvers<AgentAnswer>): Promise<{
  readonly world: SteerWorld;
  readonly first: PromiseWithResolvers<AgentAnswer>;
}> {
  const first = Promise.withResolvers<AgentAnswer>();
  const agy = createSteerableAgy(first, () => {
    first.resolve(END_TURN);
    return second.promise;
  });
  const world = await startTurn(agy, {
    firstPrompt: first,
    canSteerTurns: true,
    replySettleMs: NEVER_SETTLES_MS,
  });
  return { world, first };
}

/**
 * `agy` streams its reply through the driver, then its transcript records the reply step, and the translator reads
 * both.
 */
async function repliesOverBoth(world: SteerWorld, text: string): Promise<void> {
  world.agy.emit(updateOf({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }));
  await waitUntil(() => wasDrawn(world, text), "the reply drawn");
  world.wakeup.emit({ kind: "planner", thinking: "", content: text, toolCalls: [], usage: undefined });
  await settled(world);
}

async function endSteeredTurn(
  world: SteerWorld,
  prompts: readonly PromiseWithResolvers<AgentAnswer>[],
): Promise<void> {
  for (const prompt of prompts) {
    prompt.resolve(END_TURN);
  }
  world.stdin.end();
  await world.running;
}

/**
 * Desktop holds a person's message; then `line` is written and steered into the turn, `agy` reads it and replies.
 * Says how many results Desktop was given by the reply.
 */
async function resultsAtTheReplyAfter(line: JsonRecord, reply: string): Promise<number> {
  const second = Promise.withResolvers<AgentAnswer>();
  const { world, first } = await steeredTurn(second);
  try {
    await messageWaits(world, "wait-1", true);
    world.stdin.push(line);
    await waitUntil(() => promptCalls(world.agy).length === 2, "the line given to agy");
    agyReads(world, 2);
    await repliesOverBoth(world, reply);
    return resultsOf(world.harness.emitted).length;
  } finally {
    await endSteeredTurn(world, [first, second]);
  }
}

test("a message Desktop said waits, then said no longer waits, does not end the turn at agy's reply", async () => {
  const { world, lines } = await openTurn(NEVER_SETTLES_MS);
  try {
    await messageWaits(world, "wait-1", true);
    await messageWaits(world, "wait-2", false);
    await replied(world, lines, "Woke the subagent; it reports later.");
    await settled(world);
    expect(resultsOf(world.harness.emitted)).toHaveLength(0);
  } finally {
    await closeTurn(world);
  }
});

test("the message Desktop held, written as the next typed line and given to agy inside the turn, waits no more: agy's reply to it ends the turn only as any reply does", async () => {
  const typed = {
    type: "user",
    uuid: "u-2",
    message: { role: "user", content: [{ type: "text", text: "Also check linux" }] },
  };
  expect(await resultsAtTheReplyAfter(typed, "Linux too.")).toBe(0);
});

test("a message from seatd's inbox, steered into the turn while Desktop holds the person's message, leaves that message waiting: agy's reply ends the turn at once", async () => {
  const inbox = {
    type: "user",
    uuid: "inbox-1",
    seatdInbox: true,
    message: { role: "user", content: "Status?" },
  };
  expect(await resultsAtTheReplyAfter(inbox, "All green.")).toBe(1);
});

test("a line with an origin of its own, steered into the turn while Desktop holds the person's message, leaves that message waiting: agy's reply ends the turn at once", async () => {
  const fromPeer = {
    type: "user",
    uuid: "peer-1",
    origin: { kind: "peer" },
    message: { role: "user", content: "Build finished on the other box." },
  };
  expect(await resultsAtTheReplyAfter(fromPeer, "Noted.")).toBe(1);
});
