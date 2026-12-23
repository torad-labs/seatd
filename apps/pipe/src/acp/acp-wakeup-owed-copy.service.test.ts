import { expect, test } from "bun:test";
import { replied, resultsOf, type TranscriptLines, written } from "./_acp-background-turn-scene.ts";
import { closeTurn, openTurn, quiet, settled } from "./_acp-background-turn-world.ts";
import { agyAtWork } from "./_acp-driver-tells.ts";
import { controlLine } from "./_acp-fake.ts";
import { askOf, updateOf } from "./_acp-fake-connection.ts";
import { promptCalls, queueFollowUp, type SteerWorld, sessionStates, wasDrawn } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { parseWakeupStepsFromChunk } from "./acp-wakeup.policy.ts";
import type { AgyNews } from "./agy-connection.types.ts";

/*
 * What `agy` streams after a person's turn ended at a reply the transcript drew before the stream's copy of its end was
 * read (`acp-wakeup-copies.service.ts`): the stream owes that end. A line that may be its start is withheld; it is
 * drawn when something shows it is new (text that is not the owed end, a question `agy` asks, which comes after all it
 * said before it, a person's turn), and discarded when the whole owed end came or `agy` answers the prompt it held,
 * which closes that prompt's lines. And the record of what a turn drew past its recorded reply is what a later step is
 * read against (`acp-wakeup.service.ts`).
 */

/** What `agy` streamed of the turn before its reply: the first prompt's own chunk. */
const STREAMED = "Suite started.";
/** The reply the transcript records, of which `agy` had streamed only the start when the turn ended. */
const RECORDED = `${STREAMED} Report is ready.`;
/** The end of the reply the stream owes, in the chunks it comes in. */
const OWED_CHUNKS = [" Report ", "is ", "ready."] as const;

function said(text: string): AgyNews {
  return updateOf({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
}

function thought(text: string): AgyNews {
  return updateOf({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } });
}

/** `agy` asks the person's leave to run a command, with no turn open. */
const CALL = { toolCallId: "ask-1", title: "run_command", kind: "execute", rawInput: { command: "ls" } };
const ASK = askOf(CALL);
/** A subagent asks for the same. */
const SUBAGENTS_ASK: AgyNews = { kind: "ask", id: "ask-1", call: CALL, isSubagents: true };

async function askedAtRest(world: SteerWorld, ask: AgyNews = ASK): Promise<void> {
  world.agy.emit(ask);
  await waitUntil(
    () => world.harness.emitted.some((line) => line.type === "control_request"),
    "the question on Desktop",
  );
}

/** Desktop's assistant frames so far. */
function assistantFrames(world: SteerWorld): readonly JsonRecord[] {
  return world.harness.emitted.filter((line) => line.type === "assistant");
}

/** How many assistant frames hold `text` as a text of their own. */
function timesDrawnAlone(world: SteerWorld, text: string): number {
  const field = `"text":${JSON.stringify(text)}`;
  return assistantFrames(world).filter((line) => JSON.stringify(line).includes(field)).length;
}

/** How many assistant frames hold `text` anywhere. */
function timesDrawn(world: SteerWorld, text: string): number {
  return assistantFrames(world).filter((line) => JSON.stringify(line).includes(text)).length;
}

/** What Desktop was shown when the turn ended: how many assistant frames and session states. */
interface AtTheEnd {
  readonly frames: number;
  readonly states: number;
}

/**
 * The transcript records the reply `agy` streamed only the start of; the turn ends at it, and the stream owes the
 * rest.
 */
async function endedOwing(world: SteerWorld, lines: TranscriptLines): Promise<AtTheEnd> {
  written(world, lines.reply(RECORDED));
  await quiet(world);
  await waitUntil(() => resultsOf(world.harness.emitted).length === 1, "the turn's end at agy's reply");
  return { frames: assistantFrames(world).length, states: sessionStates(world).length };
}

/** `agy` answers the prompt it held once the turn ended at its reply. */
async function answerHeld(world: SteerWorld, stopReason: string): Promise<void> {
  world.firstPrompt.resolve({ kind: "result", result: { stopReason } });
  await quiet(world);
}

/** What Desktop was shown since the turn ended: how many assistant frames, and the session states it was told. */
function shownSince(
  world: SteerWorld,
  end: AtTheEnd,
): { readonly frames: number; readonly states: readonly unknown[] } {
  return {
    frames: assistantFrames(world).length - end.frames,
    states: sessionStates(world).slice(end.states),
  };
}

const NOTHING_SHOWN = { frames: 0, states: [] };

test("while agy owes a reply's end, it streams a thought and agy answers the prompt it held: the thought was the drawn turn's, never drawn, and Desktop stays idle", async () => {
  const { world, lines } = await openTurn();
  try {
    const end = await endedOwing(world, lines);
    world.agy.emit(thought("The report is written."));
    await settled(world);
    await answerHeld(world, "end_turn");
    expect(shownSince(world, end)).toEqual(NOTHING_SHOWN);
  } finally {
    await closeTurn(world);
  }
});

test("while agy owes a reply's end, it streams that end's first words and agy answers the prompt it held: they are not drawn again", async () => {
  const { world, lines } = await openTurn();
  try {
    const end = await endedOwing(world, lines);
    world.agy.emit(said(OWED_CHUNKS[0]));
    await settled(world);
    await answerHeld(world, "end_turn");
    expect(shownSince(world, end)).toEqual(NOTHING_SHOWN);
  } finally {
    await closeTurn(world);
  }
});

test("while agy owes a reply's end, it streams that end's first words, then a Stop, which agy answers as cancelled: they are not drawn again", async () => {
  const { world, lines } = await openTurn();
  try {
    const end = await endedOwing(world, lines);
    world.agy.emit(said(OWED_CHUNKS[0]));
    await settled(world);
    world.stdin.push(controlLine("stop-1", { subtype: "interrupt" }));
    await settled(world);
    await answerHeld(world, "cancelled");
    expect(shownSince(world, end)).toEqual(NOTHING_SHOWN);
  } finally {
    await closeTurn(world);
  }
});

test("after a reply agy streamed whole, a thought opens a turn of agy's own, which agy's answer to the prompt it held ends", async () => {
  const { world, lines } = await openTurn();
  try {
    await replied(world, lines, "Woke the subagent; it reports later.");
    await quiet(world);
    await waitUntil(() => resultsOf(world.harness.emitted).length === 1, "the turn's end at agy's reply");
    const states = sessionStates(world).length;
    world.agy.emit(thought("The subagent will report."));
    await quiet(world);
    const whileThinking = sessionStates(world).at(-1);
    await answerHeld(world, "end_turn");
    expect(whileThinking).toBe("running");
    expect(sessionStates(world).slice(states)).toEqual(["running", "idle"]);
  } finally {
    await closeTurn(world);
  }
});

test("agy streams the whole owed end in chunks: none is drawn again, and what it says next is drawn once", async () => {
  const { world, lines } = await openTurn();
  try {
    const end = await endedOwing(world, lines);
    for (const chunk of OWED_CHUNKS) {
      world.agy.emit(said(chunk));
    }
    await quiet(world);
    expect(shownSince(world, end)).toEqual(NOTHING_SHOWN);
    world.agy.emit(said("Next, the tests."));
    await quiet(world);
    expect(timesDrawnAlone(world, "Next, the tests.")).toBe(1);
  } finally {
    await closeTurn(world);
  }
});

test("while agy owes a reply's end, it streams that end's first words and the person sends a message: those words may be new, and are drawn once before the person's turn", async () => {
  const { world, lines } = await openTurn();
  try {
    await endedOwing(world, lines);
    world.agy.emit(said(OWED_CHUNKS[0]));
    await settled(world);
    queueFollowUp(world);
    await waitUntil(() => promptCalls(world.agy).length === 2, "the person's message given to agy");
    await settled(world);
    expect(timesDrawnAlone(world, OWED_CHUNKS[0])).toBe(1);
  } finally {
    await closeTurn(world);
  }
});

test("while agy owes a reply's end, agy asks the person something, then says that end's first words and answers the prompt it held: those words are new, and are drawn once", async () => {
  const { world, lines } = await openTurn();
  try {
    await endedOwing(world, lines);
    await askedAtRest(world);
    world.agy.emit(said(OWED_CHUNKS[0]));
    await settled(world);
    await answerHeld(world, "end_turn");
    expect(timesDrawnAlone(world, OWED_CHUNKS[0])).toBe(1);
  } finally {
    await closeTurn(world);
  }
});

test("while agy owes a reply's end, it streams that end's first words and agy asks the person something: those words are new, and are drawn once", async () => {
  const { world, lines } = await openTurn();
  try {
    await endedOwing(world, lines);
    world.agy.emit(said(OWED_CHUNKS[0]));
    await settled(world);
    await askedAtRest(world);
    await answerHeld(world, "end_turn");
    expect(timesDrawnAlone(world, OWED_CHUNKS[0])).toBe(1);
  } finally {
    await closeTurn(world);
  }
});

test("while agy owes a reply's end, a subagent asks leave for a call of its own: that says nothing of what agy said, so the owed end is not drawn again", async () => {
  const { world, lines } = await openTurn();
  try {
    await endedOwing(world, lines);
    await askedAtRest(world, SUBAGENTS_ASK);
    for (const chunk of OWED_CHUNKS) {
      world.agy.emit(said(chunk));
    }
    await quiet(world);
    await answerHeld(world, "end_turn");
    expect(timesDrawn(world, OWED_CHUNKS.join("").trim())).toBe(1);
  } finally {
    await closeTurn(world);
  }
});

test("agy streams more than the reply the transcript then records: only what it streamed past the reply is what a later step is read against, so the same words said again in a turn of agy's own are drawn again", async () => {
  const { world, lines } = await openTurn();
  try {
    world.agy.emit(said(" Also checked."));
    await waitUntil(() => wasDrawn(world, " Also checked."), "the words past the reply drawn");
    written(world, lines.reply(STREAMED));
    await quiet(world);
    await waitUntil(() => resultsOf(world.harness.emitted).length === 1, "the turn's end at agy's reply");
    await answerHeld(world, "end_turn");
    const before = timesDrawn(world, STREAMED);
    await agyAtWork(world, "session")(...parseWakeupStepsFromChunk(lines.reply(STREAMED)));
    await quiet(world);
    expect(timesDrawn(world, STREAMED)).toBe(before + 1);
    expect(sessionStates(world).at(-1)).toBe("idle");
  } finally {
    await closeTurn(world);
  }
});
