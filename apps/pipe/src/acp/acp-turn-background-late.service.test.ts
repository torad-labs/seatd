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
  quiet,
  STILL_RUNNING,
  settled,
} from "./_acp-background-turn-world.ts";
import { updateEnvelope } from "./_acp-fake.ts";
import { type SteerWorld, sessionStates, wasDrawn } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";

/*
 * What can still move a person's turn on `agy` once `agy` replied (`acp-turn-reply.service.ts`). Only the transcript
 * decides where the turn ends: an ACP line after the reply, of whatever kind, puts the end off by the settle wait at
 * most, and what ACP says after the end is a turn of `agy`'s own, drawn at once, but for its copy of a reply the
 * transcript drew in its place (`acp-wakeup-copies.service.ts`). When `agy` goes on by itself, its next step takes the
 * reply back inside the wait, or comes later as a turn of `agy`'s own. A person's
 * message Desktop holds is `acp-turn-message-waiting.service.test.ts`.
 */

const SLEEP = "sleep 420";
const STATUS = "git status --short";
const CLEAN = "nothing to commit, working tree clean";
const REPLY = "It is running; I will report when it finishes.";
/** The bytes of a long reply `agy` left out of its transcript. */
const CUT_BYTES = 64;
function thought(text: string): JsonRecord {
  return updateEnvelope({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } });
}

function said(text: string): JsonRecord {
  return updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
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
    await quiet(world);
    expect(answersTo(world.harness.emitted, "call-bg")).toEqual([expect.stringContaining(STILL_RUNNING)]);
    expect(resultsOf(world.harness.emitted)).toHaveLength(1);
    expect(await nextMessageGoesIn(world)).toBe(2);
  } finally {
    await closeTurn(world);
  }
});

test("ACP streams the whole reply, the transcript records it, ACP sends one thought and agy writes nothing more: the turn ends within two settle waits", async () => {
  const { world, lines } = await openTurn();
  try {
    await replied(world, lines, "Woke the subagent; it reports later.");
    world.agy.emit(thought("The subagent will report."));
    await quiet(world);
    expect(resultsOf(world.harness.emitted)).toHaveLength(1);
    expect(sessionStates(world).at(-1)).toBe("idle");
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

test("a long reply agy cut short in its transcript ends the turn while ACP still streams it: ACP's late chunks are the ended turn's, never drawn again and never a turn of agy's own", async () => {
  const { world, lines } = await openTurn();
  const start = "Here is the long report. ";
  const middle = "m".repeat(CUT_BYTES);
  const end = " That is the whole report.";
  try {
    written(world, lines.plan([SLEEP]));
    await announced(world, "call-bg", SLEEP);
    written(world, lines.background(SLEEP));
    world.agy.emit(said(start));
    await waitUntil(() => wasDrawn(world, start), "the reply's start drawn");
    written(world, lines.reply(`${start}\n<truncated ${middle.length} bytes>\n${end}`));
    await waitUntil(() => resultsOf(world.harness.emitted).length === 1, "the turn's end at agy's reply");
    const statesAtTheEnd = sessionStates(world).length;
    world.agy.emit(said(middle));
    world.agy.emit(said(end));
    await quiet(world);
    expect(sessionStates(world).slice(statesAtTheEnd)).not.toContain("running");
    expect(timesDrawn(world, middle)).toBe(0);
    expect(resultsOf(world.harness.emitted)).toHaveLength(1);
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
    world.agy.emit(said(words));
    expect(await nextMessageGoesIn(world)).toBe(2);
    expect(timesDrawn(world, words)).toBe(1);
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
