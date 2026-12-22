import { expect, test } from "bun:test";
import { replied, resultsOf, type TranscriptLines, written } from "./_acp-background-turn-scene.ts";
import { closeTurn, openTurn, quiet, settled } from "./_acp-background-turn-world.ts";
import { controlLine, updateEnvelope } from "./_acp-fake.ts";
import { promptCalls, queueFollowUp, type SteerWorld, sessionStates, wasDrawn } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField } from "./acp-json.policy.ts";

/*
 * What ACP says after a person's turn ended at a reply the transcript drew before ACP's copy of its end was read
 * (`acp-wakeup-copies.service.ts`): ACP owes that end. A line that may be its start is withheld; it is drawn when
 * something shows it is new (text that is not the owed end, a question `agy` asks, which ACP sends after all `agy` said
 * before it, a person's turn), and discarded when the whole owed end came or `agy` answers the prompt it held, which closes that prompt's lines. And the record of what a turn drew past
 * its recorded reply is what a later step is read against (`acp-wakeup.service.ts`).
 */

/** What ACP streamed of the turn before its reply: the first prompt's own chunk. */
const STREAMED = "Suite started.";
/** The reply the transcript records, of which ACP had streamed only its start when the turn ended. */
const RECORDED = `${STREAMED} Report is ready.`;
/** The end of the reply ACP owes, in the chunks it sends it in. */
const OWED_CHUNKS = [" Report ", "is ", "ready."] as const;

function said(text: string): JsonRecord {
  return updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
}

function thought(text: string): JsonRecord {
  return updateEnvelope({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } });
}

/** `agy` asks the person's leave to run a command, with no turn open. */
const ASK_ID = 41;
const ASK: JsonRecord = {
  jsonrpc: "2.0",
  id: ASK_ID,
  method: "session/request_permission",
  params: {
    toolCall: { toolCallId: "ask-1", title: "run_command", kind: "execute", rawInput: { command: "ls" } },
    options: [
      { optionId: "allow", kind: "allow_once", name: "Allow" },
      { optionId: "reject", kind: "reject_once", name: "Reject" },
    ],
  },
};

async function askedAtRest(world: SteerWorld): Promise<void> {
  world.agy.emit(ASK);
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

/** The transcript records the reply ACP streamed only the start of; the turn ends at it, and ACP owes the rest. */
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

test("while ACP owes a reply's end, it sends a thought and agy answers the prompt it held: the thought was the drawn turn's, never drawn, and Desktop stays idle", async () => {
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

test("while ACP owes a reply's end, it sends that end's first words and agy answers the prompt it held: they are not drawn again", async () => {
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

test("while ACP owes a reply's end, it sends that end's first words, then a Stop, which agy answers as cancelled: they are not drawn again", async () => {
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

test("after a reply ACP streamed whole, a thought opens a turn of agy's own, which agy's answer to the prompt it held ends", async () => {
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

test("ACP sends the whole owed end in chunks: none is drawn again, and what it says next is drawn once", async () => {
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

test("while ACP owes a reply's end, it sends that end's first words and the person sends a message: those words may be new, and are drawn once before the person's turn", async () => {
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

test("while ACP owes a reply's end, agy asks the person something, then says that end's first words and answers the prompt it held: those words are new, and are drawn once", async () => {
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

test("while ACP owes a reply's end, it sends that end's first words and agy asks the person something: those words are new, and are drawn once", async () => {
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

test("while ACP owes a reply's end, a question asked for another session, which is refused, does not end the wait: the owed end is not drawn again", async () => {
  const { world, lines } = await openTurn();
  try {
    const end = await endedOwing(world, lines);
    world.agy.emit({ ...ASK, params: { ...recordField(ASK, "params"), sessionId: "another-session" } });
    await waitUntil(() => world.agy.replies.some((reply) => reply.id === ASK_ID), "the question refused");
    for (const chunk of OWED_CHUNKS) {
      world.agy.emit(said(chunk));
    }
    await quiet(world);
    expect(shownSince(world, end)).toEqual(NOTHING_SHOWN);
  } finally {
    await closeTurn(world);
  }
});

test("ACP streams more than the reply the transcript then records: only what it streamed past the reply is what a later step is read against, so the reply's words recorded again in a step of agy's own are drawn again", async () => {
  const { world, lines } = await openTurn();
  try {
    world.agy.emit(said(" Also checked."));
    await waitUntil(() => wasDrawn(world, " Also checked."), "the words past the reply drawn");
    written(world, lines.reply(STREAMED));
    await quiet(world);
    await waitUntil(() => resultsOf(world.harness.emitted).length === 1, "the turn's end at agy's reply");
    await answerHeld(world, "end_turn");
    const before = timesDrawn(world, STREAMED);
    written(world, lines.reply(STREAMED));
    await quiet(world);
    expect(timesDrawn(world, STREAMED)).toBe(before + 1);
  } finally {
    await closeTurn(world);
  }
});
