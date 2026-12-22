import { expect, test } from "bun:test";
import {
  askPermission,
  barrier,
  callTool,
  closeScene,
  END_TURN,
  endedTurns,
  factLines,
  facts,
  frames,
  type InteractionScene,
  interactionScene,
  results,
  say,
  send,
} from "./_acp-interaction-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import type { InputFact } from "./acp-interaction.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * One whole interaction through the real session, told by the trace in one order with nothing extra: a message seatd
 * delivered (A) runs its own turn, in which `agy` asks a permission Desktop allows and gives a final answer split
 * across lines after a tool call, while a later message (B) waits for a turn of its own; `agy` then says something
 * nobody asked for, which is a turn of its own with no input; a message with no id of its own (N) is given one; and
 * when `agy` is lost before it answers a message (C), C runs again on a new `agy`, where an ask that reuses the old
 * one's request id is a new prompt, and nothing the lost one says late reaches it. Desktop is shown the same lines with
 * the trace observed or not.
 */

const A = "5eed0000-0000-4000-8000-0000000000a1";
const B = "5eed0000-0000-4000-8000-0000000000b2";
const C = "5eed0000-0000-4000-8000-0000000000c3";
const ASK = 7;
const SECOND_ASK = 8;
const PROMPTS_AFTER_B = 2;
const PROMPTS_AFTER_N = 3;
const PROMPTS_AFTER_C = 5;
const RESULTS_AFTER_U = 3;
const RESULTS_AFTER_N = 4;
const RESULTS_AFTER_C = 5;

function answerAsk(scene: InteractionScene, count: number): Promise<void> {
  return waitUntil(() => questionIds(scene).length === count, "Desktop asked").then(() => {
    scene.stdin.push({
      type: "control_response",
      response: Object.fromEntries([
        ["subtype", "success"],
        ["request_id", questionIds(scene)[count - 1] ?? ""],
        ["response", { behavior: "allow" }],
      ]),
    });
  });
}

function questionIds(scene: InteractionScene): readonly string[] {
  return frames(scene)
    .filter((line: JsonRecord) => recordField(line, "request")?.subtype === "can_use_tool")
    .map((line: JsonRecord) => stringField(line, "request_id") ?? "");
}

/** A's turn: a permission, progress, a tool, and a split final answer, with B sent later meanwhile. */
async function deliveredTurn(scene: InteractionScene): Promise<void> {
  const [agy] = scene.agys;
  send(scene, A, { seatdInbox: true });
  await waitUntil(() => scene.prompts.length === 1, "A given to agy");
  askPermission(agy, ASK, "call-write");
  await answerAsk(scene, 1);
  await waitUntil(() => agy?.replies.some((reply) => reply.id === ASK) === true, "agy allowed");
  send(scene, B, { priority: "later" });
  say(agy, "Writing the notes now.");
  callTool(agy, "call-list");
  say(agy, "Done: ");
  say(agy, "notes.md is written.");
  await barrier(agy);
  scene.prompts[0]?.resolve(END_TURN);
  await waitUntil(() => scene.prompts.length === PROMPTS_AFTER_B, "B given to agy");
  say(agy, "B answered.");
  await barrier(agy);
  scene.prompts[1]?.resolve(END_TURN);
  await waitUntil(() => results(scene).length === 2, "A's and B's results");
}

/** `agy`'s own words, then a message with no id, then C lost and run again on a new `agy`. */
async function laterWork(scene: InteractionScene): Promise<void> {
  const [first, second] = scene.agys;
  say(first, "A background job finished.");
  await waitUntil(() => results(scene).length === RESULTS_AFTER_U, "agy's own turn ended");
  scene.stdin.push({ type: "user", message: { role: "user", content: "No id of its own" } });
  await waitUntil(() => scene.prompts.length === PROMPTS_AFTER_N, "N given to agy");
  say(first, "N answered.");
  await barrier(first);
  scene.prompts[PROMPTS_AFTER_N - 1]?.resolve(END_TURN);
  await waitUntil(() => results(scene).length === RESULTS_AFTER_N, "N's result");
  send(scene, C);
  await waitUntil(() => scene.prompts.length === PROMPTS_AFTER_N + 1, "C given to agy");
  scene.prompts[PROMPTS_AFTER_N]?.resolve({ kind: "ended" });
  await waitUntil(() => scene.prompts.length === PROMPTS_AFTER_C, "C given to a new agy");
  say(first, "Late words from the lost agy.");
  askPermission(first, SECOND_ASK, "call-old");
  askPermission(second, SECOND_ASK, "call-new");
  await answerAsk(scene, 2);
  await waitUntil(
    () => second?.replies.some((reply) => reply.id === SECOND_ASK) === true,
    "the new agy allowed",
  );
  say(second, "C answered.");
  await barrier(second);
  scene.prompts[PROMPTS_AFTER_C - 1]?.resolve(END_TURN);
  await waitUntil(() => results(scene).length === RESULTS_AFTER_C, "C's result");
}

async function wholeInteraction(isObserved: boolean): Promise<InteractionScene> {
  const scene = await interactionScene({ isObserved, agyCount: 2 });
  try {
    await deliveredTurn(scene);
    await laterWork(scene);
  } finally {
    await closeScene(scene);
  }
  return scene;
}

/** The trace of the whole interaction, N being the id the session gave the message that had none. */
function wholeTrace(N: string): readonly string[] {
  return [
    "generation bound g1",
    `input ${A} admitted - g-`,
    `input ${A} dispatched - g1`,
    `turn turn-1 opened by ${A} g1`,
    "prompt opened turn-1 g1",
    "prompt allowed turn-1 g1",
    `input ${B} admitted - g-`,
    `input ${A} entered turn-1 g1`,
    `turn turn-1 ended by ${A} g1`,
    `input ${B} dispatched - g1`,
    `turn turn-2 opened by ${B} g1`,
    `input ${B} entered turn-2 g1`,
    `turn turn-2 ended by ${B} g1`,
    "turn turn-3 opened by self g1",
    "turn turn-3 ended by self g1",
    `input ${N} admitted - g-`,
    `input ${N} dispatched - g1`,
    `turn turn-4 opened by ${N} g1`,
    `input ${N} entered turn-4 g1`,
    `turn turn-4 ended by ${N} g1`,
    `input ${C} admitted - g-`,
    `input ${C} dispatched - g1`,
    `turn turn-5 opened by ${C} g1`,
    `input ${C} requeued turn-5 g1`,
    `turn turn-5 ended by ${C} g1`,
    "generation retired g1",
    "generation bound g2",
    `input ${C} dispatched - g2`,
    `turn turn-6 opened by ${C} g2`,
    "prompt opened turn-6 g2",
    "prompt allowed turn-6 g2",
    `input ${C} entered turn-6 g2`,
    `turn turn-6 ended by ${C} g2`,
    "generation retired g2",
  ];
}

test("one whole interaction is told in one order, each input, turn, prompt and connection once, and nothing more", async () => {
  const scene = await wholeInteraction(true);
  const anonymous = facts(scene).find(
    (fact): fact is InputFact => fact.kind === "input" && fact.isAnonymous === true,
  );
  const N = anonymous?.input ?? "no anonymous input";

  expect(factLines(scene)).toEqual(wholeTrace(N));
  expect(facts(scene).find((fact) => fact.kind === "input" && fact.input === A)).toMatchObject({
    origin: "inbox",
  });
  expect(endedTurns(scene).map((turn) => [turn.opener, turn.outcome, turn.reply?.text])).toEqual([
    [A, "succeeded", "Done: notes.md is written."],
    [B, "succeeded", "B answered."],
    [null, "succeeded", "A background job finished."],
    [N, "succeeded", "N answered."],
    [C, "requeued", undefined],
    [C, "succeeded", "C answered."],
  ]);
  expect(results(scene)).toEqual([
    `${A} false ""`,
    `${B} false ""`,
    `null false ""`,
    `${N} false ""`,
    `${C} false ""`,
  ]);
  expect(JSON.stringify(frames(scene))).not.toContain("Late words");
});

test("Desktop is shown the same whole interaction with the trace observed or not", async () => {
  const observed = await wholeInteraction(true);
  const unobserved = await wholeInteraction(false);

  expect(frames(unobserved)).toEqual(frames(observed));
});
