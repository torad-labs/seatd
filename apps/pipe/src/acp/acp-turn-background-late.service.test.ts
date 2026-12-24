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
import { closeTurn, nextMessageGoesIn, openTurn, quiet, settled } from "./_acp-background-turn-world.ts";
import { updateOf } from "./_acp-fake-connection.ts";
import { type SteerWorld, sessionStates, wasDrawn } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgyNews } from "./agy-connection.types.ts";

/*
 * What can still move a person's turn on `agy` once `agy` replied (`acp-turn-reply.service.ts`). Only the transcript
 * decides where the turn ends: a line of the stream after the reply, of whatever kind, puts the end off by the settle
 * wait at most, and what the stream says after the end is a turn of `agy`'s own, drawn at once, but for its copy of a
 * reply the transcript drew in its place (`acp-wakeup-copies.service.ts`). When `agy` goes on by itself, its next
 * step takes the reply back inside the wait, or comes later as a turn of `agy`'s own. A person's message Desktop
 * holds is `acp-turn-message-waiting.service.test.ts`.
 */

const SLEEP = "sleep 420";
const STATUS = "git status --short";
const CLEAN = "nothing to commit, working tree clean";
const REPLY = "It is running; I will report when it finishes.";
function thought(text: string): AgyNews {
  return updateOf({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } });
}

function said(text: string): AgyNews {
  return updateOf({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
}

/** How many of Desktop's assistant frames hold `text`. */
function timesDrawn(world: SteerWorld, text: string): number {
  return world.harness.emitted.filter(
    (line) => line.type === "assistant" && JSON.stringify(line).includes(text),
  ).length;
}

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
    world.agy.emit(said(REPLY));
    await quiet(world);
    expect(sessionStates(world).slice(statesAtTheEnd)).not.toContain("running");
    expect(timesDrawn(world, thinking)).toBe(0);
    expect(timesDrawn(world, REPLY)).toBe(1);
    expect(resultsOf(world.harness.emitted)).toHaveLength(1);
    expect(await nextMessageGoesIn(world)).toBe(2);
  } finally {
    await closeTurn(world);
  }
});

test("agy goes on past its reply by itself and its next step reaches the transcript inside the settle wait: that step takes the reply back, and the turn ends once, at the next reply", async () => {
  const { world, lines } = await openTurn();
  try {
    await replied(world, lines, "Let me check one more thing.");
    world.agy.emit(thought("I should check the tree."));
    written(world, lines.plan([STATUS]));
    await quiet(world);
    const whileWorking = resultsOf(world.harness.emitted).length;
    await announced(world, "call-status", STATUS);
    answered(world, "call-status", CLEAN);
    written(world, lines.finish(CLEAN));
    await replied(world, lines, "The tree is clean.");
    await quiet(world);
    expect(whileWorking).toBe(0);
    expect(resultsOf(world.harness.emitted)).toHaveLength(1);
    expect(answersTo(world.harness.emitted, "call-status")).toEqual([expect.stringContaining(CLEAN)]);
    expect(await nextMessageGoesIn(world)).toBe(2);
  } finally {
    await closeTurn(world);
  }
});

test("agy goes on past its reply by itself and its next step reaches the transcript after the settle wait: the turn has ended, and the work is a turn of agy's own that its transcript ends", async () => {
  const { world, lines } = await openTurn();
  try {
    await replied(world, lines, "Let me check one more thing.");
    world.agy.emit(thought("I should check the tree."));
    await quiet(world);
    const atTheEnd = resultsOf(world.harness.emitted).length;
    const statesAtTheEnd = sessionStates(world).length;
    world.agy.emit(announcement("call-status", STATUS));
    await settled(world);
    written(world, lines.plan([STATUS]));
    await waitUntil(() => wasDrawn(world, `"id":"call-status"`), "the card of agy's own step");
    answered(world, "call-status", CLEAN);
    world.agy.emit(said("The tree is clean."));
    await settled(world);
    written(world, lines.finish(CLEAN));
    written(world, lines.reply("The tree is clean."));
    await quiet(world);
    expect(atTheEnd).toBe(1);
    expect(sessionStates(world).slice(statesAtTheEnd)).toEqual(["running", "idle"]);
    expect(answersTo(world.harness.emitted, "call-status")).toEqual([expect.stringContaining(CLEAN)]);
  } finally {
    await closeTurn(world);
  }
});
