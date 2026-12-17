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
import { updateEnvelope } from "./_acp-fake.ts";
import { type SteerWorld, sessionStates } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";

/*
 * What can still move a person's turn on `agy` once `agy` replied (`acp-turn-reply.service.ts`). `agy`'s transcript
 * and its ACP stream arrive in either order, so an ACP line read after the reply may tell of what came before it: it
 * puts the turn's end off by the settle wait at most. Only `agy` going on past its reply takes the reply back: its
 * transcript's record of going back to work, or, on ACP, a thought after the whole reply was streamed, which is how
 * `agy` goes on on its own, with no read.
 */

const SLEEP = "sleep 420";
const STATUS = "git status --short";
const CLEAN = "nothing to commit, working tree clean";
const REPLY = "It is running; I will report when it finishes.";

function thought(text: string): JsonRecord {
  return updateEnvelope({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } });
}

/** How many of Desktop's assistant frames hold `text`. */
function timesDrawn(world: SteerWorld, text: string): number {
  return world.harness.emitted.filter(
    (line) => line.type === "assistant" && JSON.stringify(line).includes(text),
  ).length;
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
