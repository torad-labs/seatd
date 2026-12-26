import { expect, test } from "bun:test";
import { verifyInterfaceConformance } from "@seatd/protocol/pipe-conformance";
import { claudeStreamAdapter } from "./claude-stream-adapter.service.ts";
import { adapterContract, observe } from "./pipe-adapter.contract.ts";

const action = { generation: 1, id: "x", actor: "owner", name: "input", payload: { text: "hi" } };
const echo = '{"type":"user","uuid":"x","isReplay":true}\n';
const ask =
  '{"type":"control_request","request_id":"q","request":{"subtype":"can_use_tool","tool_name":"Read","input":{"path":"a"},"tool_use_id":"tool"}}\n';
const result =
  '{"type":"result","subtype":"success","uuid":"00000000-0000-0000-0000-000000000001","result":"","usage":{"input_tokens":5,"output_tokens":3}}\n';
const assistant =
  '{"type":"assistant","message":{"content":[{"type":"text","text":"working"},{"type":"tool_use"},{"type":"thinking","text":"private"},{"type":"text","text":"final"}]}}\n';
const call =
  '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"c","name":"Read","input":{"path":"a"}}]}}\n';
const answered = `${JSON.stringify({
  type: "user",
  message: {
    role: "user",
    content: [
      {
        type: "tool_result",
        content: [{ type: "text", text: "file" }],
        ...Object.fromEntries([["tool_use_id", "c"]]),
      },
    ],
  },
})}\n`;
function taskFrame(subtype: string, fields: Readonly<Record<string, unknown>>): string {
  return `${JSON.stringify({ type: "system", subtype, ...Object.fromEntries([["task_id", "t"]]), ...fields })}\n`;
}
adapterContract("claude-stream", {
  open: () => claudeStreamAdapter("owner"),
  action,
  input: '{"type":"user","uuid":"x","message":{"role":"user","content":"hi"},"parent_tool_use_id":null}\n',
  ignoredBeforeOutput: ['{"type":"user","uuid":"older"}\n'],
  payloads: { turnEnded: { opener: "x", reply: "final" }, usage: { quantity: 8 } },
  output:
    echo +
    ask +
    '{"type":"control_cancel_request","request_id":"q"}\n' +
    '{"type":"system","subtype":"task_started","task_id":"t"}\n' +
    call +
    answered +
    assistant +
    result +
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
    "toolStarted",
    "toolEnded",
    "turnEnded",
    "usage",
    "taskEnded",
  ],
});
test("a turn reports successful and refused tool calls and loses only the unfinished call on interrupt", async () => {
  const adapter = claudeStreamAdapter("owner");
  await adapter.driver.initialize(1);
  const sent = await adapter.driver.act(action);
  expect(sent.facts.map((f) => f.payload.status)).toEqual(["accepted", "dispatched"]);
  const opened = await observe(adapter, echo);
  expect(opened[1]?.payload.status).toBe("entered");
  expect(await observe(adapter, '{"type":"result","parent_tool_use_id":"tool"}\n')).toEqual([]);
  const calls = await observe(adapter, call + answered);
  const [started, ended] = calls;
  expect(started?.payload).toEqual({ call: "c", tool: "Read", turn: "1:turn:1", input: { path: "a" } });
  expect(ended?.payload).toEqual({ call: "c", result: "ok", output: "file" });
  const refused = await observe(
    adapter,
    call + answered.replace('"tool_use_id":"c"', '"tool_use_id":"c","is_error":true'),
  );
  expect(refused.at(-1)?.payload).toMatchObject({ call: "c", result: "error" });
  const lastCall = await observe(adapter, call);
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
  const trace = [...sent.facts, ...opened, ...calls, ...refused, ...lastCall, ...ack];
  expect(verifyInterfaceConformance(trace, ["conversation@1"]).ok).toBe(false);
  const over = await observe(adapter, '{"type":"result","subtype":"interrupted"}\n');
  expect(verifyInterfaceConformance([...trace, ...over], ["conversation@1"]).ok).toBe(true);
  expect(over.find((fact) => fact.name === "toolEnded")?.payload).toEqual({ call: "c", result: "lost" });
});
test("a command the turn waits for is a task only once it goes on without it", async () => {
  const adapter = claudeStreamAdapter("owner");
  await adapter.driver.initialize(1);
  const waited = Object.fromEntries([["is_backgrounded", false]]);
  const letGo = Object.fromEntries([["is_backgrounded", true]]);
  const title = { description: "Run the tests" };
  const done = taskFrame("task_notification", { status: "completed", ...waited });
  expect(await observe(adapter, taskFrame("task_started", { ...title, ...waited }) + done)).toEqual([]);
  const facts = await observe(
    adapter,
    taskFrame("task_started", { ...title, ...waited }) +
      taskFrame("task_updated", letGo) +
      taskFrame("task_notification", { status: "failed", ...letGo }),
  );
  expect(facts.map((fact) => fact.name)).toEqual(["taskStarted", "taskEnded"]);
  expect(facts.map((fact) => fact.payload)).toMatchObject([
    { kind: "background", title: "Run the tests" },
    { status: "failed" },
  ]);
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
  expect(await observe(adapter, assistant)).toEqual([]);
  const facts = await observe(adapter, result);
  expect(facts[1]?.payload).toMatchObject({ opener: null, status: "incomplete", reply: null });
  const text = '{"type":"assistant","message":{"content":[{"type":"text","text":"next"}]}}\n';
  const next = await observe(adapter, echo + text + identified);
  expect(next.at(-1)?.payload).toMatchObject({ opener: "x", reply: "next" });
  expect(verifyInterfaceConformance([...sent.facts, ...facts, ...next], ["conversation@1"]).ok).toBe(true);
});

test("repeated requests cost only the bad line, and cancelling one prevents native id reuse", async () => {
  const adapter = claudeStreamAdapter("owner");
  const { driver } = adapter;
  await driver.initialize(1);
  const batch = await driver.receive({ generation: 1, chunk: ask + ask + cancel });
  expect(batch.unread).toContain("could not be read: 1");
  expect(batch.facts.map((fact) => fact.name)).toEqual(["promptOpened", "promptSettled"]);
  expect(verifyInterfaceConformance(batch.facts, ["prompt@1"]).ok).toBe(true);
  const duplicate = ask.replace('"tool"', '"another"');
  const again = await adapter.driver.receive({ generation: 1, chunk: duplicate });
  expect(again).toMatchObject({ outcome: "accepted", facts: [] });
  expect(again.unread).toContain("reused request");
  expect(await observe(adapter, cancel)).toEqual([]);
  const sent = await driver.act(action);
  expect(sent.outcome).toBe("accepted");
  const turn = await observe(adapter, echo + identified);
  expect(
    verifyInterfaceConformance([...batch.facts, ...sent.facts, ...turn], ["conversation@1", "prompt@1"]).ok,
  ).toBe(true);
});

test("a model, effort or mode is asked of the program and settled by its own answer to that request", async () => {
  const adapter = claudeStreamAdapter("owner");
  await adapter.driver.initialize(1);
  const answer = (id: string, fields: Readonly<Record<string, unknown>>): string => {
    const response = { ...Object.fromEntries([["request_id", id]]), ...fields };
    return `${JSON.stringify({ type: "control_response", response })}\n`;
  };
  for (const [name, payload, request, told] of [
    ["set_model", { value: "m-2" }, { subtype: "set_model", model: "m-2" }, { model: "m-2" }],
    [
      "set_effort",
      { effort: "high" },
      { subtype: "apply_flag_settings", settings: { effortLevel: "high" } },
      { effort: "high" },
    ],
    ["set_mode", { value: "plan" }, { subtype: "set_permission_mode", mode: "plan" }, { mode: "plan" }],
  ] as const) {
    const sent = await adapter.driver.act({ ...action, id: name, name, payload });
    expect(sent.outcome, name).toBe("accepted");
    expect(
      sent.input.map((line): unknown => JSON.parse(line)),
      name,
    ).toEqual([{ type: "control_request", ...Object.fromEntries([["request_id", name]]), request }]);
    expect(await observe(adapter, answer("another", { subtype: "success" })), name).toEqual([]);
    const facts = await observe(adapter, answer(name, { subtype: "success" }));
    expect(
      facts.map((fact) => [fact.name, fact.payload]),
      name,
    ).toEqual([
      ["settings", { from: "session", ...told }],
      ["session", { status: "ready", action: name }],
    ]);
  }

  await adapter.driver.act({ ...action, id: "no", name: "set_mode", payload: { value: "auto" } });
  const words = "auto mode is not available";
  const refused = await observe(adapter, answer("no", { subtype: "error", error: words }));
  expect(refused.map(({ payload }) => payload)).toEqual([{ status: "failed", action: "no", detail: words }]);

  await adapter.driver.act({ ...action, id: "late", name: "set_model", payload: { value: "m-3" } });
  const lost = await adapter.driver.replace(2);
  expect(lost.facts.map(({ payload }) => payload)).toEqual([
    { status: "failed", action: "late", detail: "the program ended before it answered" },
  ]);
  const unnamed = await adapter.driver.act({
    ...action,
    generation: 2,
    id: "e",
    name: "set_model",
    payload: {},
  });
  expect(unnamed).toMatchObject({ outcome: "refused", reason: "no model was named", input: [] });
});

test("an input meant for one turn goes into that turn or nowhere", async () => {
  const { driver } = claudeStreamAdapter("owner");
  await driver.initialize(1);
  const steer = (id: string, turn: string): ReturnType<typeof driver.act> =>
    driver.act({ ...action, id, payload: { text: "more", turn } });
  expect((await steer("early", "1:turn:1")).outcome).toBe("refused");
  await driver.act(action);
  await driver.receive({ generation: 1, chunk: echo });
  expect((await steer("other", "1:turn:2")).outcome).toBe("refused");
  expect((await steer("open", "1:turn:1")).input).toHaveLength(1);
  await driver.receive({ generation: 1, chunk: result });
  const late = await steer("late", "1:turn:1");
  expect(late).toMatchObject({ outcome: "refused", input: [], facts: [] });
});
