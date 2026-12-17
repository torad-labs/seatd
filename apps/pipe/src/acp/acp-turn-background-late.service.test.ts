import { expect, test } from "bun:test";
import {
  announced,
  announcement,
  answered,
  answersTo,
  replied,
  resultsOf,
  written,
} from "./_acp-background-turn-scene.ts";
import {
  closeTurn,
  nextMessageGoesIn,
  openTurn,
  QUIET_MS,
  STILL_RUNNING,
} from "./_acp-background-turn-world.ts";
import { controlLine, findControlReply, updateEnvelope } from "./_acp-fake.ts";
import {
  agyReads,
  createSteerableAgy,
  promptCalls,
  type SteerWorld,
  sessionStates,
  startTurn,
  wasDrawn,
} from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";

/*
 * What can still move a person's turn on `agy` once `agy` replied (`acp-turn-reply.service.ts`). `agy`'s transcript
 * and its ACP stream arrive in either order, so an ACP line read after the reply may tell of what came before it: it
 * puts the turn's end off by the settle wait at most. Only `agy` going on past its reply takes the reply back: its
 * transcript's record of going back to work, or, on ACP, a thought after the whole reply was streamed, which is how
 * `agy` goes on on its own, with no read. And a person's message that waits ends the turn at the reply at once, but
 * only while it still waits: not once Desktop says it no longer does, nor once it was given to `agy` inside the turn.
 */

const SLEEP = "sleep 420";
const STATUS = "git status --short";
const CLEAN = "nothing to commit, working tree clean";
const REPLY = "It is running; I will report when it finishes.";
/** Past any test here: a turn that ends ended without waiting for the reply to settle. */
const NEVER_SETTLES_MS = 600_000;
const END_TURN: AcpAnswer = { kind: "result", result: { stopReason: "end_turn" } };

function thought(text: string): JsonRecord {
  return updateEnvelope({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } });
}

/** How many of Desktop's assistant frames hold `text`. */
function timesDrawn(world: SteerWorld, text: string): number {
  return world.harness.emitted.filter(
    (line) => line.type === "assistant" && JSON.stringify(line).includes(text),
  ).length;
}

/** Desktop says whether a person's message waits, and has its answer. */
async function messageWaits(world: SteerWorld, id: string, isWaiting: boolean): Promise<void> {
  world.stdin.push(controlLine(id, { subtype: "set_message_waiting", waiting: isWaiting }));
  await waitUntil(() => findControlReply(world.harness.emitted, id) !== undefined, `${id} answered`);
}

test("ACP announces a command after agy's reply, though the transcript said before it that the command still runs: the turn ends at the reply, the command's card answered in it", async () => {
  const { world, lines } = await openTurn();
  try {
    written(world, lines.plan([SLEEP]));
    written(world, lines.detached(SLEEP));
    await replied(world, lines, REPLY);
    world.agy.emit(announcement("call-bg", SLEEP));
    await waitUntil(() => resultsOf(world.harness.emitted).length === 1, "the turn's end at agy's reply");
    await Bun.sleep(QUIET_MS);
    expect(answersTo(world.harness.emitted, "call-bg")).toEqual([expect.stringContaining(STILL_RUNNING)]);
    expect(resultsOf(world.harness.emitted)).toHaveLength(1);
    expect(await nextMessageGoesIn(world)).toBe(2);
  } finally {
    await closeTurn(world);
  }
});

test("a command's turn ended at the transcript's reply before ACP streamed agy's thinking and the reply: they are the ended turn's, drawn once at most, and agy begins no turn of its own", async () => {
  const { world, lines } = await openTurn();
  const thinking = "The command keeps running.";
  try {
    written(world, lines.plan([SLEEP]));
    await announced(world, "call-bg", SLEEP);
    written(world, lines.background(SLEEP));
    written(world, lines.reply(REPLY));
    await waitUntil(() => resultsOf(world.harness.emitted).length === 1, "the turn's end at agy's reply");
    const statesAtTheEnd = sessionStates(world).length;
    world.agy.emit(thought(thinking));
    world.agy.emit(
      updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: REPLY } }),
    );
    await Bun.sleep(QUIET_MS);
    expect(sessionStates(world).slice(statesAtTheEnd)).not.toContain("running");
    expect(timesDrawn(world, thinking)).toBe(0);
    expect(timesDrawn(world, REPLY)).toBe(1);
    expect(resultsOf(world.harness.emitted)).toHaveLength(1);
    expect(await nextMessageGoesIn(world)).toBe(2);
  } finally {
    await closeTurn(world);
  }
});

test("the transcript's reply is read before ACP streams the end of agy's thinking and the reply: the turn still ends at the reply, drawn once", async () => {
  const { world, lines } = await openTurn();
  const words = "Woke the subagent; it reports later.";
  try {
    written(world, lines.reply(words));
    world.agy.emit(thought("The subagent will report."));
    world.agy.emit(
      updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: words } }),
    );
    expect(await nextMessageGoesIn(world)).toBe(2);
    expect(timesDrawn(world, words)).toBe(1);
  } finally {
    await closeTurn(world);
  }
});

test("agy goes on past its reply on its own, with no read: its thought after the whole reply keeps the turn while its transcript is silent, and the turn ends once, at the next reply", async () => {
  const { world, lines } = await openTurn();
  try {
    await replied(world, lines, "Let me check one more thing.");
    world.agy.emit(thought("I should check the tree."));
    await Bun.sleep(QUIET_MS);
    written(world, lines.plan([STATUS]));
    const whileWorking = resultsOf(world.harness.emitted).length;
    await announced(world, "call-status", STATUS);
    answered(world, "call-status", CLEAN);
    written(world, lines.finish(CLEAN));
    await replied(world, lines, "The tree is clean.");
    await waitUntil(
      () => resultsOf(world.harness.emitted).length === 1,
      "the turn's end at agy's next reply",
    );
    await Bun.sleep(QUIET_MS);
    expect(whileWorking).toBe(0);
    expect(resultsOf(world.harness.emitted)).toHaveLength(1);
    expect(answersTo(world.harness.emitted, "call-status")).toEqual([expect.stringContaining(CLEAN)]);
    expect(await nextMessageGoesIn(world)).toBe(2);
  } finally {
    await closeTurn(world);
  }
});

test("a message Desktop said waits, then said no longer waits, does not end the turn at agy's reply", async () => {
  const { world, lines } = await openTurn(NEVER_SETTLES_MS);
  try {
    await messageWaits(world, "wait-1", true);
    await messageWaits(world, "wait-2", false);
    await replied(world, lines, "Woke the subagent; it reports later.");
    await Bun.sleep(QUIET_MS);
    expect(resultsOf(world.harness.emitted)).toHaveLength(0);
  } finally {
    await closeTurn(world);
  }
});

test("a message that waited and was then given to agy inside the turn no longer waits: agy's reply to it ends the turn only as any reply does", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const steeredPrompt = Promise.withResolvers<AcpAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => {
    firstPrompt.resolve(END_TURN);
    return steeredPrompt.promise;
  });
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true, replySettleMs: NEVER_SETTLES_MS });
  try {
    await messageWaits(world, "wait-1", true);
    world.stdin.push({
      type: "user",
      uuid: "u-2",
      message: { role: "user", content: [{ type: "text", text: "Also check linux" }] },
    });
    await waitUntil(() => promptCalls(agy).length === 2, "the waiting message given to agy");
    agyReads(world, 2);
    world.agy.emit(
      updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Linux too." } }),
    );
    await waitUntil(() => wasDrawn(world, "Linux too."), "the reply drawn");
    world.wakeup.emit({
      kind: "planner",
      thinking: "",
      content: "Linux too.",
      toolCalls: [],
      usage: undefined,
    });
    await Bun.sleep(QUIET_MS);
    const atTheReply = resultsOf(world.harness.emitted).length;
    steeredPrompt.resolve(END_TURN);
    await waitUntil(() => resultsOf(world.harness.emitted).length === 1, "the turn's end at agy's answer");
    expect(atTheReply).toBe(0);
  } finally {
    firstPrompt.resolve(END_TURN);
    steeredPrompt.resolve(END_TURN);
    world.stdin.end();
    await world.running;
  }
});
