import { expect, test } from "bun:test";
import { askUserQuestionLine, createScene, desktopReplyLine, wireOf } from "./_pipe-question-scene.ts";

function prompt(requestId: string): string {
  return askUserQuestionLine({ requestId, toolUseId: "shared", questions: [{ question: requestId }] });
}
test("subagent and sidechain results leave the parent question answerable", async () => {
  const scene = createScene();
  scene.tracker.onChildLine(prompt("parent"));
  scene.tracker.onChildLine(JSON.stringify({ type: "result", ...wireOf([["parent_tool_use_id", "other"]]) }));
  scene.tracker.onChildLine(JSON.stringify({ isSidechain: true, type: "result" }));
  const answers = { parent: "blue" };
  const outcome = await scene.tracker.answer({ id: "control", kind: "answerQuestion", answers });
  expect(outcome).toMatchObject({ ok: true, requestId: "parent" });
  expect(JSON.parse(scene.toChild[0] ?? "")).toMatchObject({
    response: { ...wireOf([["request_id", "parent"]]), response: { updatedInput: { answers } } },
  });
});

test("a shared tool use does not choose a question; its unique request id does", async () => {
  const scene = createScene();
  scene.tracker.onChildLine(prompt("first"));
  scene.tracker.onChildLine(prompt("second"));
  const result = await scene.tracker.answer({
    id: "ambiguous",
    kind: "answerQuestion",
    toolUseId: "shared",
    deny: true,
  });
  expect(result).toMatchObject({ ok: false, errorKind: "refused" });
  expect(scene.toChild).toEqual([]);
  expect(scene.toDesktop).toEqual([]);
  const selected = await scene.tracker.answer({
    id: "unique",
    kind: "answerQuestion",
    toolUseId: "second",
    deny: true,
  });
  expect(selected).toMatchObject({ ok: true, requestId: "second" });
  expect(JSON.parse(scene.toChild[0] ?? "")).toMatchObject({
    response: { ...wireOf([["request_id", "second"]]), response: { behavior: "deny" } },
  });
});

test("a late answer for a reused request id cannot dismiss the replacement's question", async () => {
  const scene = createScene();
  scene.tracker.onChildLine(prompt("same"));
  scene.tracker.onChildLine(prompt("again"));
  expect(
    await scene.tracker.answer({ kind: "answerQuestion", id: "old", toolUseId: "same", deny: true }),
  ).toMatchObject({
    ok: true,
  });
  await scene.tracker.answer({ kind: "answerQuestion", id: "other", deny: true });
  scene.tracker.onChildReplaced();
  scene.tracker.onChildLine(
    askUserQuestionLine({ requestId: "same", toolUseId: "new", questions: [{ question: "Color?" }] }),
  );
  expect(scene.tracker.tryInterceptStdin(desktopReplyLine("same", "allow"))).toBe(true);
  const answer = await scene.tracker.answer({
    kind: "answerQuestion",
    id: "new",
    answers: { "Color?": "green" },
  });
  expect(answer).toMatchObject({ ok: true, toolUseId: "new" });
  expect(JSON.parse(scene.toChild.at(-1) ?? "")).toMatchObject({
    response: { response: { updatedInput: { answers: { "Color?": "green" } } } },
  });

  // The same race with an identified approval: only the answer naming the new call passes.
  scene.tracker.onChildLine(
    '{"type":"control_request","request_id":"again","request":{"subtype":"can_use_tool","tool_name":"Read","tool_use_id":"fresh","input":{}}}',
  );
  const approval =
    '{"type":"control_response","response":{"request_id":"again","subtype":"success","response":{"toolUseID":"fresh","behavior":"allow"}}}';
  expect(scene.tracker.tryInterceptStdin(approval)).toBe(false);
  expect(scene.tracker.tryInterceptStdin(desktopReplyLine("again", "deny"))).toBe(true);
});
