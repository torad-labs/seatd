import { expect, test } from "bun:test";
import {
  assistantTexts,
  barrier,
  CANCELLED,
  callTool,
  closeScene,
  END_TURN,
  endedTurns,
  type InteractionScene,
  interactionScene,
  readStep,
  results,
  say,
  send,
  think,
} from "./_acp-interaction-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, WakeupTranscriptStep } from "./acp.types.ts";

/*
 * A turn's reply, as the trace tells it through the real session: exactly the text of `agy`'s last answer, never its
 * progress words before a tool call, its thoughts, or an attempt it threw away; the transcript's copy of it is its
 * evidence, and a late copy over the pipe does not say it twice. A turn stopped or failed has no reply. Desktop's
 * result text stays empty throughout: the reply is the trace's, not a change to what Desktop is shown.
 */

const A = "5eed0000-0000-4000-8000-0000000000a1";
const STEER = "5eed0000-0000-4000-8000-0000000000b2";
const REFUSED: AgentAnswer = { kind: "refused", message: "Internal error" };

function plannerStep(content: string, isDiscarded = false): WakeupTranscriptStep {
  return { kind: "planner", thinking: "", content, toolCalls: [], usage: undefined, isDiscarded };
}

async function saidAll(scene: InteractionScene, text: string): Promise<void> {
  say(scene.agys[0], text);
  await barrier(scene.agys[0]);
}

async function turnOf(
  scene: InteractionScene,
  steps: () => Promise<void>,
  answer: AgentAnswer = END_TURN,
): Promise<void> {
  send(scene, A);
  await waitUntil(() => scene.prompts.length === 1, "A given to agy");
  await steps();
  scene.prompts[0]?.resolve(answer);
  await waitUntil(() => results(scene).length === 1, "A's result");
}

test("the reply is exactly the last answer, split, spaced and in any script, past progress words, a tool, a thought and a dropped attempt", async () => {
  const scene = await interactionScene();
  const [agy] = scene.agys;
  try {
    await turnOf(scene, async () => {
      say(agy, "Let me look at the files.");
      callTool(agy, "call-1");
      think(agy, "Which one holds it?");
      say(agy, "A first draft");
      await barrier(agy);
      scene.wakeup.emit(plannerStep("A first draft", true));
      say(agy, "  Found it:\n");
      say(agy, "naïve café — ✓ 42 \n");
      await barrier(agy);
    });
  } finally {
    await closeScene(scene);
  }

  const [turn] = endedTurns(scene);
  expect(turn?.outcome).toBe("succeeded");
  expect(turn?.reply?.text).toBe("  Found it:\nnaïve café — ✓ 42 \n");
  expect(results(scene)).toEqual([`${A} false ""`]);
});

test("the transcript's copy of the answer is its evidence, and a late copy over the pipe does not give the reply twice", async () => {
  const scene = await interactionScene();
  const [agy] = scene.agys;
  try {
    await turnOf(scene, async () => {
      scene.wakeup.emit(plannerStep("The answer is 42."));
      say(agy, "The answer is 42.");
      await barrier(agy);
    });
  } finally {
    await closeScene(scene);
  }

  const [turn] = endedTurns(scene);
  expect(turn).toMatchObject({
    outcome: "succeeded",
    reply: { text: "The answer is 42.", evidence: "transcript" },
  });
  expect(assistantTexts(scene).join("")).toBe("The answer is 42.");
});

test("a steer between streamed chunks credits only the follow-up regardless of the split", async () => {
  for (const [first, last, text] of [
    ["571", "\n\nPONG", "\n\nPONG"],
    ["57", "\n\nPONG", "\n\nPONG"],
    ["57", "1\n\nPONG", "\n\nPONG"],
    ["57", "1 more", "1 more"],
    ["571\n\nPO", "NG", "\n\nPONG"],
    ["Earlier words\n\n571", "\n\nPONG", "\n\nPONG"],
  ] as const) {
    const split = JSON.stringify({ first, last });
    const scene = await interactionScene();
    const [agy] = scene.agys;
    try {
      send(scene, A);
      await waitUntil(() => scene.prompts.length === 1, "A given");
      scene.wakeup.emit(readStep(scene, 1));
      send(scene, STEER);
      await waitUntil(() => scene.prompts.length === 2, "steer given");
      say(agy, first);
      await barrier(agy);
      scene.wakeup.emit(plannerStep("571"));
      scene.wakeup.emit(readStep(scene, 2));
      say(agy, last);
      await barrier(agy);
      scene.wakeup.emit(plannerStep(text.trimStart()));
      scene.prompts[1]?.resolve(END_TURN);
      await waitUntil(() => results(scene).length === 1, "turn ended");
    } finally {
      await closeScene(scene);
    }
    expect(assistantTexts(scene), split).toEqual([first, last]);
    expect(endedTurns(scene)[0], split).toMatchObject({
      opener: A,
      contributors: [{ input: STEER, evidence: "read" }],
      outcome: "succeeded",
      reply: { text, evidence: "transcript" },
    });
  }
});

test("a turn stopped or refused has no reply, whatever agy had said", async () => {
  const stopped = await interactionScene();
  const refused = await interactionScene();
  try {
    await turnOf(stopped, () => saidAll(stopped, "Half an answer"), CANCELLED);
    await turnOf(refused, () => saidAll(refused, "Half an answer"), REFUSED);
  } finally {
    await closeScene(stopped);
    await closeScene(refused);
  }

  expect(endedTurns(stopped).map((turn) => [turn.outcome, turn.reply])).toEqual([["interrupted", undefined]]);
  expect(endedTurns(refused).map((turn) => [turn.outcome, turn.reply])).toEqual([["failed", undefined]]);
});
