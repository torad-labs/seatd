import { expect, test } from "bun:test";
import { verifyInterfaceConformance } from "@seatd/protocol/pipe-conformance";
import { claudeStreamAdapter } from "./claude-stream-adapter.service.ts";
import { adapterContract, failureOf, observe } from "./pipe-adapter.contract.ts";

const action = { generation: 1, id: "x", actor: "owner", name: "input", payload: { text: "hi" } };
const echo = '{"type":"user","uuid":"x","isReplay":true}\n';
const ask =
  '{"type":"control_request","request_id":"q","request":{"subtype":"can_use_tool","tool_name":"Read","input":{"path":"a"},"tool_use_id":"tool"}}\n';
const result =
  '{"type":"result","subtype":"success","uuid":"00000000-0000-0000-0000-000000000001","result":"","usage":{"input_tokens":5,"output_tokens":3}}\n';
const assistant =
  '{"type":"assistant","message":{"content":[{"type":"text","text":"working"},{"type":"tool_use"},{"type":"thinking","text":"private"},{"type":"text","text":"final"}]}}\n';
adapterContract("claude-stream", {
  open: () => claudeStreamAdapter("owner"),
  action,
  input: '{"type":"user","uuid":"x","message":{"role":"user","content":"hi"},"parent_tool_use_id":null}\n',
  output:
    echo +
    ask +
    '{"type":"control_cancel_request","request_id":"q"}\n' +
    '{"type":"system","subtype":"task_started","task_id":"t"}\n' +
    assistant +
    result +
    JSON.stringify(
      Object.fromEntries([
        ["type", "system"],
        ["subtype", "task_notification"],
        ["task_id", "t"],
        ["status", "completed"],
      ]),
    ) +
    "\n",
  names: [
    "input",
    "input",
    "turnOpened",
    "input",
    "promptOpened",
    "promptSettled",
    "taskStarted",
    "turnEnded",
    "usage",
    "taskEnded",
  ],
});
test("only a matching echo confirms entry, nested output and replayed results own no reply", async () => {
  const adapter = claudeStreamAdapter("owner");
  await adapter.driver.initialize(1);
  const sent = await adapter.driver.act(action);
  expect(sent.facts.map((f) => f.payload.status)).toEqual(["accepted", "dispatched"]);
  expect(await observe(adapter, '{"type":"user","uuid":"older"}\n')).toEqual([]);
  const opening = await observe(adapter, echo);
  expect(opening[1]?.payload.status).toBe("entered");
  expect(await observe(adapter, '{"type":"result","parent_tool_use_id":"tool"}\n')).toEqual([]);
  expect(await observe(adapter, assistant)).toEqual([]);
  const facts = await observe(adapter, result + result);
  expect(facts.map((f) => f.payload.reply)).toEqual(["final", undefined]);
  const totalTokens = 8;
  expect(facts[1]?.payload.quantity).toBe(totalTokens);
});
test("permission is answered only on its live card by its owner, even after native id reuse", async () => {
  const adapter = claudeStreamAdapter("owner");
  await adapter.driver.initialize(1);
  const [card] = await observe(adapter, ask);
  const answer = {
    ...action,
    name: "permission",
    payload: { native: "q", call: "tool", prompt: card?.payload.prompt, decision: "allow" },
  };
  expect((await adapter.driver.act({ ...answer, actor: "reader" })).outcome).toBe("refused");
  expect((await adapter.driver.act({ ...answer, id: "wrong", name: "question" })).outcome).toBe("refused");
  expect((await adapter.driver.act(answer)).input[0]).toContain('"updatedInput":{"path":"a"}');
  expect((await adapter.driver.act({ ...answer, id: "late" })).outcome).toBe("refused");
  await adapter.driver.replace(2);
  const [next] = (await adapter.observers[0]?.observe({ generation: 2, chunk: ask })) ?? [];
  expect(next?.payload.prompt).not.toBe(card?.payload.prompt);
  expect((await adapter.driver.act({ ...answer, generation: 2 })).outcome).toBe("refused");
});
test("preapproved delivery can reuse the input's ID, but not another decision from the same sender", async () => {
  const adapter = claudeStreamAdapter("owner");
  await adapter.driver.initialize(1);
  await adapter.driver.act(action);
  const [card] = await observe(adapter, ask);
  const answer = {
    ...action,
    name: "permission",
    payload: { native: "q", call: "tool", prompt: card?.payload.prompt, decision: "allow" },
  };
  expect((await adapter.driver.act(answer)).outcome).toBe("refused");
  const delegated = { ...answer, deliveredBy: "delegate" };
  expect((await adapter.driver.act(delegated)).outcome).toBe("accepted");
  const [next] = await observe(adapter, ask.replace('"q"', '"second"'));
  const payload = { ...answer.payload, native: "second", prompt: next?.payload.prompt };
  expect((await adapter.driver.act({ ...delegated, payload })).outcome).toBe("refused");
  expect((await adapter.driver.act({ ...delegated, payload, id: "next" })).outcome).toBe("accepted");
});

test("interrupt acknowledgement fails until that turn has stop evidence", async () => {
  const adapter = claudeStreamAdapter("owner");
  await adapter.driver.initialize(1);
  const sent = await adapter.driver.act(action);
  const opened = await observe(adapter, echo);
  const interrupt = await adapter.driver.act({
    ...action,
    id: "i",
    name: "interrupt",
    payload: { turn: opened[0]?.payload.turn },
  });
  expect(interrupt.input[0]).toContain("interrupt");
  const ack = await observe(
    adapter,
    '{"type":"control_response","response":{"subtype":"success","request_id":"i"}}\n',
  );
  const trace = [...sent.facts, ...opened, ...ack];
  expect(verifyInterfaceConformance(trace, ["conversation@1"]).ok).toBe(false);
  const end = await observe(adapter, '{"type":"result","subtype":"interrupted"}\n');
  expect(verifyInterfaceConformance([...trace, ...end], ["conversation@1"]).ok).toBe(true);
});

test("live text deltas assemble once and a question cannot authorize a tool", async () => {
  const adapter = claudeStreamAdapter("owner");
  await adapter.driver.initialize(1);
  const sent = await adapter.driver.act(action);
  const opening = await observe(adapter, echo + ask.replace("Read", "AskUserQuestion"));
  const prompt = opening.at(-1)?.payload.prompt;
  const payload = { prompt, native: "q", call: "tool", answers: { q: "yes" } };
  expect((await adapter.driver.act({ ...action, id: "bad", name: "permission", payload })).outcome).toBe(
    "refused",
  );
  const answer = await adapter.driver.act({ ...action, id: "good", name: "question", payload });
  expect(answer.input[0]).toContain('"answers":{"q":"yes"}');
  const delta =
    '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}}\n';
  const facts = await observe(adapter, delta + delta + result);
  expect(facts[0]?.payload.reply).toBe("hihi");
  expect(
    verifyInterfaceConformance(
      [...sent.facts, ...opening, ...answer.facts, ...facts],
      ["conversation@1", "prompt@1"],
    ),
  ).toMatchObject({ ok: true });
});

test("replacement settles unanswered prompts and unconfirmed dispatch without assigning the next reply", async () => {
  const adapter = claudeStreamAdapter("owner");
  await adapter.driver.initialize(1);
  const sent = await adapter.driver.act(action);
  const opened = await observe(adapter, echo + ask);
  const steer = await adapter.driver.act({ ...action, id: "y" });
  const retired = await adapter.driver.replace(2);
  expect(retired.facts.map((f) => f.payload.outcome ?? f.payload.status)).toEqual([
    "lost",
    "uncertain",
    "replaced",
  ]);
  expect(
    verifyInterfaceConformance(
      [...sent.facts, ...opened, ...steer.facts, ...retired.facts],
      ["conversation@1", "prompt@1"],
    ),
  ).toMatchObject({ ok: true });
  expect(await observe(adapter, result)).toEqual([]);
  const live = await adapter.driver.receive({ generation: 2, chunk: assistant + result });
  expect(live.facts[0]?.payload.opener).toBeNull();
  expect(live.facts[1]?.payload.reply).toBe("final");
});

const identified = '{"type":"result","subtype":"success","user_message_uuid":"x","result":""}\n';
const cancel = '{"type":"control_cancel_request","request_id":"q"}\n';
test("a later echo or identified result binds earlier assistant text and deltas", async () => {
  const delta =
    '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}}\n';
  for (const [output, expected] of [
    [assistant + identified, "final"],
    [delta + echo + result, "hi"],
    [delta + assistant + echo + result, "final"],
  ] as const) {
    const adapter = claudeStreamAdapter("owner");
    await adapter.driver.initialize(1);
    const sent = await adapter.driver.act(action);
    const facts = await observe(adapter, output);
    const end = facts.find((fact) => fact.name === "turnEnded");
    expect(end?.payload).toMatchObject({ opener: "x", status: "succeeded", reply: expected });
    expect(verifyInterfaceConformance([...sent.facts, ...facts], ["conversation@1"]).ok).toBe(true);
  }
});

test("an ambiguous reply ends incomplete and cannot leak into the next identified turn", async () => {
  const adapter = claudeStreamAdapter("owner");
  await adapter.driver.initialize(1);
  const sent = await adapter.driver.act(action);
  const facts = await observe(adapter, assistant + result);
  expect(facts[1]?.payload).toMatchObject({ opener: null, status: "incomplete", reply: null });
  const text = '{"type":"assistant","message":{"content":[{"type":"text","text":"next"}]}}\n';
  const next = await observe(adapter, echo + text + identified);
  expect(next.at(-1)?.payload).toMatchObject({ opener: "x", reply: "next" });
  expect(verifyInterfaceConformance([...sent.facts, ...facts, ...next], ["conversation@1"]).ok).toBe(true);
});

test("a settled native id cannot be reused for a new call vulnerable to delayed cancellation", async () => {
  const adapter = claudeStreamAdapter("owner");
  await adapter.driver.initialize(1);
  const facts = await observe(adapter, ask + cancel);
  expect(verifyInterfaceConformance(facts, ["prompt@1"]).ok).toBe(true);
  const duplicate = ask.replace('"tool"', '"another"');
  expect(await failureOf(observe(adapter, duplicate))).toContain("reused request");
  expect(await observe(adapter, cancel)).toEqual([]);
});

test("a failed batch cannot publish later facts with unpublished causal parents", async () => {
  const adapter = claudeStreamAdapter("owner");
  const { driver } = adapter;
  await driver.initialize(1);
  const batch = driver.receive({ generation: 1, chunk: ask + ask });
  expect(await failureOf(batch)).toContain("reused request");
  expect(await observe(adapter, cancel)).toEqual([]);
  expect((await driver.act(action)).outcome).toBe("refused");
  expect((await driver.replace(2)).outcome).toBe("refused");
});
