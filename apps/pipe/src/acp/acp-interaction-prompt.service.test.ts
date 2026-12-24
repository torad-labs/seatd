import { expect, test } from "bun:test";
import { choiceQuestion } from "./_acp-agent-surface-rows.ts";
import { type AgentReply, updateOf } from "./_acp-fake-connection.ts";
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
/** The call `agy` asks about, whose id it may use again for a later one. */
const ASK = "call-1";
/** Which ask of its test comes after the turn ended. */
const AFTER_THE_TURN = 3;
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
    askPermission(agy, ASK);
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
  const input = Object.fromEntries([
    ["file_path", "notes.md"],
    ["old_string", ""],
    ["new_string", ""],
  ]);
  const started = scene.seen.find((seen) => seen.kind === "work" && seen.fact.kind === "tool");
  expect(started).toMatchObject({ kind: "work", fact: { call: "call-1", tool: "Edit", input } });
  expect(opened).toMatchObject({
    native: ASK,
    prompt: questionIds(scene)[0],
    ask: "permission",
    call: "call-1",
    tool: "Edit",
    title: "Write notes.md",
    input,
  });
  expect(agy?.replies).toEqual([{ id: ASK, decision: "allow" }]);
  const openedAt = scene.seen.findIndex((seen) => seen.kind === "fact" && seen.fact.kind === "prompt");
  const askedAt = scene.seen.findIndex(
    (seen) => seen.kind === "frame" && recordField(seen.line, "request")?.subtype === "can_use_tool",
  );
  expect(openedAt).toBeGreaterThanOrEqual(0);
  expect(askedAt).toBeGreaterThan(openedAt);
});

test("a denial, a withdrawal by agy, its id used again and an ask between turns, which belongs to none, are told apart", async () => {
  const scene = await interactionScene();
  const [agy] = scene.agys;
  try {
    send(scene, A);
    await waitUntil(() => scene.prompts.length === 1, "A given to agy");
    askPermission(agy, ASK);
    answer(scene, await asked(scene, 1), { behavior: "deny", message: "no" });
    await waitUntil(() => agy?.replies.some((reply) => reply.id === ASK) === true, "agy answered");
    askPermission(agy, ASK);
    await asked(scene, 2);
    agy?.emit({ kind: "withdrawn", id: ASK });
    await waitUntil(() => factLines(scene).includes("prompt withdrawn turn-1 g1"), "the ask withdrawn");
    scene.prompts[0]?.resolve(END_TURN);
    await waitUntil(() => results(scene).length === 1, "A's result");
    askPermission(agy, ASK);
    answer(scene, await asked(scene, AFTER_THE_TURN), { behavior: "allow" });
    await waitUntil(() => agy?.replies.some((reply) => reply.decision === "allow") === true, "agy answered");
  } finally {
    await closeScene(scene);
  }

  expect(factLines(scene).filter((line) => line.startsWith("prompt"))).toEqual([
    "prompt opened turn-1 g1",
    "prompt denied turn-1 g1",
    "prompt opened turn-1 g1",
    "prompt withdrawn turn-1 g1",
    "prompt opened - g1",
    "prompt allowed - g1",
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
    askPermission(first, ASK);
    await asked(scene, 1);
    scene.prompts[0]?.resolve({ kind: "ended" });
    await waitUntil(() => results(scene).length === 1, "A's result");
    send(scene, B);
    await waitUntil(() => scene.prompts.length === 2, "B given to a new agy");
    askPermission(second, ASK);
    answer(scene, await asked(scene, 2), allowed("call-1"));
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
  // Each `agy` named its call `call-1`, as Desktop is told. They are two calls, and each card is about its own.
  expect(startedCalls(scene)).toEqual(["call-1", "call-1_g2"]);
  expect(openedPrompts(scene).map(({ call }) => call)).toEqual(startedCalls(scene));
  // The allow given on the second connection reaches only the `agy` that asked it there.
  expect(first?.replies.filter((reply) => reply.decision === "allow")).toEqual([]);
  expect(second?.replies).toEqual([{ id: ASK, decision: "allow" }]);
});

test("a question about a call id agy uses again is asked, and answered, about the call it was drawn with", async () => {
  const scene = await interactionScene();
  const [agy] = scene.agys;
  const answerNth = async (nth: number): Promise<void> => {
    agy?.emit(choiceQuestion(ASK));
    const request = await asked(scene, nth);
    const card = recordField(
      frames(scene).find((line) => line.request_id === request),
      "request",
    );
    const updatedInput = { ...recordField(card, "input"), answers: ANSWERS };
    answer(scene, request, { ...allowed(card?.tool_use_id ?? ""), updatedInput });
    await waitUntil(() => agy?.replies.length === nth, "agy answered");
    agy?.emit(updateOf({ sessionUpdate: "tool_call_update", toolCallId: ASK, status: "completed" }));
  };
  try {
    send(scene, A);
    await waitUntil(() => scene.prompts.length === 1, "A given to agy");
    await answerNth(1);
    await answerNth(2);
  } finally {
    await closeScene(scene);
  }
  expect(startedCalls(scene)).toEqual(["call-1", "call-1_r2"]);
  expect(openedPrompts(scene).map(({ call }) => call)).toEqual(startedCalls(scene));
  const answered: AgentReply = { id: ASK, decision: "reply", text: expect.stringContaining("Left") };
  expect(agy?.replies).toEqual([answered, answered]);
});
