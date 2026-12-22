import { expect, test } from "bun:test";
import { ELICITATION_PARAMS } from "./_acp-agent-surface-rows.ts";
import {
  askPermission,
  closeScene,
  END_TURN,
  factLines,
  facts,
  frames,
  type InteractionScene,
  interactionScene,
  results,
  send,
} from "./_acp-interaction-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord, JsonValue } from "./acp.types.ts";
import type { PromptOpenedFact } from "./acp-interaction.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * A permission `agy` asks, as the trace tells it through the real session: opened before Desktop is asked, in the turn
 * and on the connection it was asked on, and settled once by what became of it: allowed or denied by Desktop's
 * answer, withdrawn by `agy`, or lost with its connection. An answer to nothing settles nothing.
 */

const A = "5eed0000-0000-4000-8000-0000000000a1";
/** The id `agy` asks by, which it may use again for a later ask. */
const ASK = 7;
const ANSWERS: JsonRecord = Object.fromEntries([["Which way?", "Left"]]);

/** The ids Desktop was asked permissions by, in order. */
function questionIds(scene: InteractionScene): readonly string[] {
  return frames(scene)
    .filter((line) => recordField(line, "request")?.subtype === "can_use_tool")
    .map((line) => stringField(line, "request_id") ?? "");
}

function answer(scene: InteractionScene, requestId: string, response: JsonRecord): void {
  scene.stdin.push({
    type: "control_response",
    response: Object.fromEntries([
      ["subtype", "success"],
      ["request_id", requestId],
      ["response", response],
    ]),
  });
}

/** Desktop's allow for the call its card is about. */
function allowed(call: JsonValue): JsonRecord {
  return Object.fromEntries([
    ["behavior", "allow"],
    ["toolUseID", call],
  ]);
}

function openedPrompts(scene: InteractionScene): readonly PromptOpenedFact[] {
  return facts(scene).filter(
    (fact): fact is PromptOpenedFact => fact.kind === "prompt" && fact.status === "opened",
  );
}

function startedCalls(scene: InteractionScene): string[] {
  return scene.seen.flatMap((seen) => {
    if (seen.kind === "work" && seen.fact.kind === "tool" && seen.fact.status === "started") {
      return [seen.fact.call];
    }
    return [];
  });
}

async function asked(scene: InteractionScene, count: number): Promise<string> {
  await waitUntil(() => questionIds(scene).length === count, "Desktop asked");
  return questionIds(scene)[count - 1] ?? "";
}

test("a permission is opened before Desktop is asked, in its turn, and Desktop's allow reaches agy and settles it once", async () => {
  const scene = await interactionScene();
  const [agy] = scene.agys;
  try {
    send(scene, A);
    await waitUntil(() => scene.prompts.length === 1, "A given to agy");
    askPermission(agy, ASK, "call-1");
    const question = await asked(scene, 1);
    answer(scene, question, { behavior: "allow" });
    await waitUntil(() => agy?.replies.some((reply) => reply.id === ASK) === true, "agy answered");
    answer(scene, question, { behavior: "deny", message: "too late" });
    answer(scene, "no-such-question", { behavior: "allow" });
    scene.prompts[0]?.resolve(END_TURN);
    await waitUntil(() => results(scene).length === 1, "A's result");
  } finally {
    await closeScene(scene);
  }

  expect(factLines(scene).filter((line) => line.startsWith("prompt"))).toEqual([
    "prompt opened turn-1 g1",
    "prompt allowed turn-1 g1",
  ]);
  const [opened] = openedPrompts(scene);
  expect(opened).toMatchObject({ native: String(ASK), prompt: questionIds(scene)[0] });
  expect(agy?.replies.find((reply) => reply.id === ASK)).toMatchObject({
    result: { outcome: { outcome: "selected", optionId: "allow" } },
  });
  const openedAt = scene.seen.findIndex((seen) => seen.kind === "fact" && seen.fact.kind === "prompt");
  const askedAt = scene.seen.findIndex(
    (seen) => seen.kind === "frame" && recordField(seen.line, "request")?.subtype === "can_use_tool",
  );
  expect(askedAt).toBeGreaterThan(openedAt);
});

test("a denial, a withdrawal by agy, and agy's id used again for a new ask are each told apart", async () => {
  const scene = await interactionScene();
  const [agy] = scene.agys;
  try {
    send(scene, A);
    await waitUntil(() => scene.prompts.length === 1, "A given to agy");
    askPermission(agy, ASK, "call-1");
    answer(scene, await asked(scene, 1), { behavior: "deny", message: "no" });
    await waitUntil(() => agy?.replies.some((reply) => reply.id === ASK) === true, "agy answered");
    askPermission(agy, ASK, "call-2");
    await asked(scene, 2);
    agy?.emit({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: ASK } });
    await waitUntil(() => factLines(scene).includes("prompt withdrawn turn-1 g1"), "the ask withdrawn");
    scene.prompts[0]?.resolve(END_TURN);
    await waitUntil(() => results(scene).length === 1, "A's result");
  } finally {
    await closeScene(scene);
  }

  expect(factLines(scene).filter((line) => line.startsWith("prompt"))).toEqual([
    "prompt opened turn-1 g1",
    "prompt denied turn-1 g1",
    "prompt opened turn-1 g1",
    "prompt withdrawn turn-1 g1",
  ]);
  const [first, second] = openedPrompts(scene);
  expect(first?.native).toBe(second?.native);
  expect(first?.prompt).not.toBe(second?.prompt);
});

test("a permission open when its connection is lost closes with its turn, and an ask on the next connection is its own", async () => {
  const B = "5eed0000-0000-4000-8000-0000000000b2";
  const scene = await interactionScene({ agyCount: 2 });
  const [first, second] = scene.agys;
  try {
    send(scene, A);
    await waitUntil(() => scene.prompts.length === 1, "A given to agy");
    askPermission(first, ASK, "call-1");
    await asked(scene, 1);
    scene.prompts[0]?.resolve({ kind: "ended" });
    await waitUntil(() => results(scene).length === 1, "A's result");
    send(scene, B);
    await waitUntil(() => scene.prompts.length === 2, "B given to a new agy");
    askPermission(second, ASK, "call-1");
    const question = await asked(scene, 2);
    answer(scene, question, allowed(openedPrompts(scene)[1]?.call ?? ""));
    await waitUntil(() => second?.replies.some((reply) => reply.id === ASK) === true, "the new agy answered");
    scene.prompts[1]?.resolve(END_TURN);
    await waitUntil(() => results(scene).length === 2, "B's result");
  } finally {
    await closeScene(scene);
  }

  expect(factLines(scene).filter((line) => line.startsWith("prompt") || line.includes(" ended "))).toEqual([
    "prompt opened turn-1 g1",
    "prompt lost turn-1 g1",
    `turn turn-1 ended by ${A} g1`,
    "prompt opened turn-2 g2",
    "prompt allowed turn-2 g2",
    `turn turn-2 ended by ${B} g2`,
  ]);
  // Each `agy` named its call `call-1`: they are two calls, and each card is about its own.
  const cards = openedPrompts(scene).map(({ call }) => call);
  expect(startedCalls(scene)).toEqual(cards);
  expect(new Set(cards).size).toBe(2);
  // The allow given on the second connection reaches only the `agy` that asked it there.
  expect(first?.replies.filter((reply) => reply.id === ASK)).toEqual([
    { id: ASK, result: { outcome: { outcome: "cancelled" } } },
  ]);
});

test("a permission agy asks between turns belongs to no turn", async () => {
  const scene = await interactionScene();
  const [agy] = scene.agys;
  try {
    askPermission(agy, ASK, "call-1");
    answer(scene, await asked(scene, 1), { behavior: "allow" });
    await waitUntil(() => agy?.replies.some((reply) => reply.id === ASK) === true, "agy answered");
  } finally {
    await closeScene(scene);
  }

  expect(factLines(scene).filter((line) => line.startsWith("prompt"))).toEqual([
    "prompt opened - g1",
    "prompt allowed - g1",
  ]);
});

test("a question about a call id an earlier connection used is asked, and answered, about its own call", async () => {
  const B = "5eed0000-0000-4000-8000-0000000000b2";
  const scene = await interactionScene({ agyCount: 2 });
  const [first, second] = scene.agys;
  const params = { ...ELICITATION_PARAMS, toolCallId: "call-1" };
  const question = { jsonrpc: "2.0", id: ASK, method: "elicitation/create", params };
  try {
    send(scene, A);
    await waitUntil(() => scene.prompts.length === 1, "A given to agy");
    first?.emit(question);
    await asked(scene, 1);
    scene.prompts[0]?.resolve({ kind: "ended" });
    await waitUntil(() => results(scene).length === 1, "A's result");
    send(scene, B);
    await waitUntil(() => scene.prompts.length === 2, "B given to a new agy");
    second?.emit(question);
    const request = await asked(scene, 2);
    const card = frames(scene).find((line) => line.request_id === request);
    const { tool_use_id: call, input } = recordField(card, "request") ?? {};
    const updatedInput = { ...recordField({ input: input ?? null }, "input"), answers: ANSWERS };
    answer(scene, request, { ...allowed(call ?? ""), updatedInput });
    await waitUntil(() => second?.replies.some((reply) => reply.id === ASK) === true, "the new agy answered");
  } finally {
    await closeScene(scene);
  }
  expect(startedCalls(scene)).toEqual(openedPrompts(scene).map(({ call }) => call));
  expect(new Set(startedCalls(scene)).size).toBe(2);
  expect(second?.replies.find((reply) => reply.id === ASK)).toMatchObject({ result: { action: "accept" } });
});
