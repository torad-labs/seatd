import { expect, test } from "bun:test";
import { wireObject } from "../acp/acp-json.policy.ts";
import { askUserQuestionLine, createScene, desktopReplyLine, TURN_LINE } from "./_pipe-question-scene.ts";

function prompt(requestId: string): string {
  return askUserQuestionLine({ requestId, toolUseId: "shared", questions: [{ question: requestId }] });
}
test("subagent and sidechain results leave the parent question answerable", async () => {
  const scene = createScene();
  scene.tracker.onChildLine(prompt("parent"));
  scene.tracker.onChildLine(
    JSON.stringify({ type: "result", ...wireObject([["parent_tool_use_id", "other"]]) }),
  );
  scene.tracker.onChildLine(JSON.stringify({ isSidechain: true, type: "result" }));
  const answers = { parent: "blue" };
  const outcome = await scene.tracker.answer({ id: "control", kind: "answerQuestion", answers });
  expect(outcome).toMatchObject({ ok: true, requestId: "parent" });
  expect(JSON.parse(scene.toChild[0] ?? "")).toMatchObject({
    response: { ...wireObject([["request_id", "parent"]]), response: { updatedInput: { answers } } },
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
    response: { ...wireObject([["request_id", "second"]]), response: { behavior: "deny" } },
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

const DENY = { id: "control", kind: "answerQuestion", deny: true } as const;
const SENT = '{"type":"user","uuid":"mine","message":{"role":"user","content":"hello"}}';
const ECHO = '{"type":"user","uuid":"mine","isReplay":true,"message":{"role":"user","content":"hello"}}';

function resultFor(uuid: string): string {
  return JSON.stringify({ type: "result", subtype: "success", ...wireObject([["user_message_uuid", uuid]]) });
}

test("a turn's result ends its own question and leaves a subagent's, until the program withdraws it", async () => {
  const scene = createScene();
  const ask = { toolUseId: "tool", questions: [{ question: "Color?" }] };
  scene.openTurn.onChildLine(TURN_LINE);
  scene.openTurn.onChildLine(askUserQuestionLine({ ...ask, requestId: "main" }));
  scene.openTurn.onChildLine(askUserQuestionLine({ ...ask, requestId: "first", agentId: "agent-1" }));
  scene.openTurn.onChildLine(askUserQuestionLine({ ...ask, requestId: "second", agentId: "agent-2" }));
  scene.openTurn.onChildLine('{"type":"result","subtype":"success"}');

  expect(await scene.tracker.answer({ ...DENY, toolUseId: "main" })).toMatchObject({
    errorKind: "not-pending",
  });
  expect(await scene.tracker.answer({ ...DENY, toolUseId: "first" })).toMatchObject({
    ok: true,
    requestId: "first",
  });
  scene.openTurn.onChildLine('{"type":"control_cancel_request","request_id":"second"}');
  expect(await scene.tracker.answer(DENY)).toMatchObject({ errorKind: "not-pending" });
  expect(scene.toChild).toHaveLength(1);
});

test("a permission a subagent waits for past the turn still takes Desktop's answer under a reused id", async () => {
  const scene = createScene();
  scene.openTurn.onChildLine(prompt("same"));
  await scene.tracker.answer(DENY);
  scene.tracker.onChildReplaced();
  scene.openTurn.onChildLine(
    '{"type":"control_request","request_id":"same","request":{"subtype":"can_use_tool","tool_name":"Bash","tool_use_id":"fresh","agent_id":"agent-1","input":{}}}',
  );
  scene.openTurn.onChildLine('{"type":"result","subtype":"success"}');
  const allowed =
    '{"type":"control_response","response":{"request_id":"same","subtype":"success","response":{"toolUseID":"fresh","behavior":"allow"}}}';
  expect(scene.tracker.tryInterceptStdin(allowed)).toBe(false);
});

test("a result for another message leaves the running turn's question open; its own ends it", async () => {
  const scene = createScene();
  scene.openTurn.onUserLine(SENT);
  scene.openTurn.onChildLine(ECHO);
  scene.openTurn.onChildLine(prompt("first"));
  scene.openTurn.onChildLine(resultFor("other"));
  expect(await scene.tracker.answer(DENY)).toMatchObject({ ok: true, requestId: "first" });

  scene.openTurn.onChildLine(prompt("second"));
  scene.openTurn.onChildLine(resultFor("mine"));
  expect(await scene.tracker.answer(DENY)).toMatchObject({ errorKind: "not-pending" });
});

test("a question asked between turns stays open through the turns after it, even with a message already sent", async () => {
  const scene = createScene();
  scene.openTurn.onUserLine(SENT);
  scene.openTurn.onChildLine(prompt("between"));
  scene.openTurn.onChildLine(ECHO);
  scene.openTurn.onChildLine(prompt("within"));
  scene.openTurn.onChildLine(resultFor("mine"));
  expect(await scene.tracker.answer(DENY)).toMatchObject({ ok: true, requestId: "between" });
});
