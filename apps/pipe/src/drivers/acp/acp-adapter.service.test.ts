import { expect, test } from "bun:test";
import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { createAcpAdapter } from "./acp-adapter.service.ts";
import { last, line, methodOf, OPTIONS, result, rpcContract, Scene } from "./rpc-adapter.contract.ts";

const SESSION = "s";
const START = 3;
const STEER = 4;
const SECOND = 5;
const END = { stopReason: "end_turn" };
function update(fields: Fields): string {
  return line({ method: "session/update", params: { sessionId: SESSION, update: fields } });
}
function chunk(text: string): string {
  return update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
}
const ASK = line({
  id: 1,
  method: "session/request_permission",
  params: {
    sessionId: SESSION,
    toolCall: { toolCallId: "call" },
    options: [{ kind: "allow_once", optionId: "yes" }],
  },
});
const QUESTION = line({
  id: 2,
  method: "elicitation/create",
  params: { sessionId: SESSION, toolCallId: "question" },
});
const TOOL = update({
  sessionUpdate: "tool_call",
  toolCallId: "job",
  title: "List the files",
  kind: "execute",
  rawInput: { command: "ls" },
});
const DONE = update({
  sessionUpdate: "tool_call_update",
  toolCallId: "job",
  status: "completed",
  content: [{ type: "content", content: { type: "text", text: "a b" } }],
});
const CONTEXT = 12;
const USAGE = update({ sessionUpdate: "usage_update", used: CONTEXT, size: 100 });
async function opened(): Promise<Scene> {
  const scene = new Scene(createAcpAdapter(OPTIONS));
  if (methodOf(await scene.start()) !== "initialize") {
    throw new Error("missing initialize");
  }
  if (methodOf(await scene.read(result(1, { protocolVersion: 1 }))) !== "session/new") {
    throw new Error("missing session/new");
  }
  await scene.read(result(2, { sessionId: SESSION }));
  return scene;
}
test("after draining queued work a stop belongs only to the new turn, not a replayed reply", async () => {
  const scene = await opened();
  expect(methodOf(await scene.act("input", { text: "brief" }, "opener"))).toBe("session/prompt");
  await scene.read(chunk("first I look"), TOOL, DONE, chunk("the "), chunk("reply"), USAGE, ASK);
  expect(last(scene.facts, "toolStarted")).toEqual({
    call: "job",
    tool: "execute",
    title: "List the files",
    turn: scene.turn,
    input: { command: "ls" },
  });
  expect(last(scene.facts, "toolEnded")).toEqual({ call: "job", result: "ok", output: "a b" });
  expect((await scene.act("input", { text: "queued" }, "next")).input).toEqual([]);
  expect((await scene.act("drain", { barrier: "transport" })).outcome).toBe("refused");
  expect((await scene.answer()).input).toEqual([
    line({ id: 1, result: { outcome: { outcome: "selected", optionId: "yes" } } }),
  ]);
  await scene.read(QUESTION);
  expect((await scene.act("question", { ...scene.prompt, answers: { key: "ok" } })).input).toEqual([
    line({ id: 2, result: { action: "accept", content: { key: "ok" } } }),
  ]);
  const next = await scene.read(result(START, END));
  expect(methodOf(next)).toBe("session/prompt");
  expect(last(scene.facts, "turnEnded")).toMatchObject({
    opener: "opener",
    status: "succeeded",
    reply: "the reply",
    unconfirmed: [],
  });
  expect(last(scene.facts, "usage")).toMatchObject({
    measurement: "context",
    unit: "tokens",
    mode: "snapshot",
    provenance: "usage_update",
  });
  await scene.read(chunk("ok"), result(STEER, END));
  expect((await scene.act("drain", { barrier: "settlement" })).outcome).toBe("accepted");
  await scene.act("input", { text: "stop this" });
  expect((await scene.read(result(STEER, END))).facts).toEqual([]);
  await scene.read(TOOL, ASK);
  await scene.answer();
  const stop = await scene.act("interrupt", { turn: scene.turn });
  expect(methodOf(stop)).toBe("session/cancel");
  await scene.read(USAGE, result(SECOND, { stopReason: "cancelled" }));
  expect(last(scene.facts, "interruptAcknowledged").turn).toBe(scene.turn);
  expect(last(scene.facts, "toolEnded").result).toBe("lost");
  expect(last(scene.facts, "turnEnded").status).toBe("interrupted");
  expect((await scene.act("drain", { barrier: "settlement" })).outcome).toBe("accepted");
  expect((await scene.act("drain", { barrier: "handover" })).outcome).toBe("refused");
  scene.exit();
  expect((await scene.act("drain", { barrier: "handover" })).outcome).toBe("accepted");
  expect(await scene.verify()).toEqual({ ok: true, unchecked: [] });
});
test("the modes an ACP agent offers are told with its session", async () => {
  const scene = new Scene(createAcpAdapter(OPTIONS));
  await scene.start();
  await scene.read(result(1, { protocolVersion: 1 }));
  const modes = { currentModeId: "ask", availableModes: [{ id: "ask", name: "Ask" }] };
  await scene.read(result(2, { sessionId: SESSION, modes }));
  expect(last(scene.facts, "session")).toEqual({ status: "ready", session: SESSION, modes });
});
test("a question an ACP agent asks can be declined without answers, and then nobody answered it", async () => {
  const scene = await opened();
  await scene.act("input", { text: "work" });
  await scene.read(QUESTION);
  await scene.refuse("question", scene.prompt);
  expect((await scene.act("question", { ...scene.prompt, decision: "deny" })).input).toEqual([
    line({ id: 2, result: { action: "decline" } }),
  ]);
  expect(last(scene.facts, "promptSettled")).toEqual({
    native: "2",
    call: "question",
    kind: "question",
    prompt: scene.prompt.prompt,
    outcome: "withdrawn",
  });
});

test("a question of the session, of no tool call, is shown and its answer reaches the agent", async () => {
  const scene = await opened();
  await scene.act("input", { text: "work" });
  const params = { sessionId: SESSION, mode: "form", message: "Which one?", requestedSchema: {} };
  await scene.read(line({ id: 2, method: "elicitation/create", params }));
  expect(scene.prompt).toMatchObject({ native: "2", kind: "question", title: "Which one?" });
  expect((await scene.act("question", { ...scene.prompt, answers: { key: "ok" } })).input).toEqual([
    line({ id: 2, result: { action: "accept", content: { key: "ok" } } }),
  ]);
});

test("a stop answers each open request as cancelled, once, and so one the agent sent before it read the stop", async () => {
  const scene = await opened();
  await scene.act("input", { text: "work" });
  await scene.read(ASK);
  const permission = scene.prompt;
  await scene.read(QUESTION);
  const question = scene.prompt;
  const stop = await scene.act("interrupt", { turn: scene.turn });
  expect(stop.input).toEqual([
    line({ method: "session/cancel", params: { sessionId: SESSION } }),
    line({ id: 1, result: { outcome: { outcome: "cancelled" } } }),
    line({ id: 2, result: { action: "cancel" } }),
  ]);
  expect(stop.facts.map(({ name, payload }) => [name, payload.native, payload.outcome])).toEqual([
    ["promptSettled", "1", "withdrawn"],
    ["promptSettled", "2", "withdrawn"],
  ]);
  await scene.refuse("permission", { ...permission, decision: "allow" });
  await scene.refuse("question", { ...question, answers: {} });
  expect((await scene.act("interrupt", { turn: scene.turn })).input).toEqual([]);
  expect((await scene.read(ASK.replace('"id":1', '"id":9'))).input).toEqual([
    line({ id: 9, result: { outcome: { outcome: "cancelled" } } }),
  ]);
  await scene.read(result(START, { stopReason: "cancelled" }));
  expect(last(scene.facts, "turnEnded").status).toBe("interrupted");
  await scene.act("input", { text: "next" });
  expect((await scene.read(ASK)).input).toEqual([]);
});

test("a replaced ACP launcher loses its tool and its question, and gives back what it never sent", async () => {
  const scene = await opened();
  await scene.act("input", { text: "brief" }, "first");
  await scene.act("input", { text: "unread" }, "again");
  await scene.read(TOOL, ASK);
  const stale = scene.prompt;
  const retired = await scene.replace();
  expect(last(retired.facts, "promptSettled").outcome).toBe("lost");
  expect(last(retired.facts, "toolEnded").result).toBe("lost");
  expect((await scene.adapter.driver.receive({ generation: 1, chunk: ASK + DONE })).facts).toEqual([]);
  const sent = await scene.read(result(1, {}), result(2, { sessionId: SESSION }));
  expect(sent.input.at(-1)).toContain("unread");
  await scene.read(ASK, USAGE);
  expect((await scene.act("permission", { ...stale, decision: "allow" })).outcome).toBe("refused");
  await scene.answer();
  await scene.read(chunk("ok"), result(START, END));
  expect(last(scene.facts, "turnEnded").opener).toBe("again");
  scene.exit();
  expect((await scene.act("drain", { barrier: "handover" })).outcome).toBe("accepted");
  expect(await scene.verify()).toEqual({ ok: true, unchecked: [] });
});
test("ACP refused mode rolls back the whole candidate without attributing refusal to effort", async () => {
  const scene = await opened();
  const active = { model: "old", effort: "high", mode: "plan" };
  await scene.act("open", active);
  let id = START - 1;
  const nextId = (): number => {
    id += 1;
    return id;
  };
  await scene.read(
    result(nextId(), { sessionId: "adopted" }),
    result(nextId(), {}),
    result(nextId(), {}),
    result(nextId(), {}),
  );
  await scene.act("open", { model: "new", effort: "low", mode: "auto" });
  const failed = await scene.read(
    result(nextId(), { sessionId: "candidate" }),
    result(nextId(), {}),
    result(nextId(), {}),
    line({ id: nextId(), error: { message: "bad mode" } }),
  );
  expect(last(failed.facts, "session")).toMatchObject({ status: "failed", retained: "adopted" });
  expect(
    failed.facts.filter((f) => f.name === "configuration").map((f) => [f.payload.key, f.payload.status]),
  ).toMatchObject([
    ["model", { kind: "launchFailed" }],
    ["effort", { kind: "launchFailed" }],
    ["mode", { kind: "refused", words: "bad mode" }],
  ]);
  await scene.act("open", {});
  const retry = await scene.read(
    result(nextId(), { sessionId: SESSION }),
    result(nextId(), {}),
    result(nextId(), {}),
    result(nextId(), {}),
  );
  expect(last(retry.facts, "session")).toMatchObject(active);
  expect(retry.input.join("")).toContain("thought_level");
  await scene.act("input", { text: "new turn" });
  await scene.read(TOOL, DONE, USAGE, ASK);
  await scene.answer();
  await scene.read(result(nextId(), END));
  scene.exit();
  await scene.act("drain", { barrier: "handover" });
  expect(await scene.verify()).toEqual({ ok: true, unchecked: [] });
});
rpcContract("ACP", {
  create: () => createAcpAdapter(OPTIONS),
  handshake: [result(1, {}), result(2, { sessionId: SESSION })],
  input: line({
    id: START,
    method: "session/prompt",
    params: { sessionId: SESSION, prompt: [{ type: "text", text: "hello" }] },
  }),
  output: [TOOL, DONE, ASK, USAGE, chunk("hello"), result(START, END)].join(""),
  names: ["input", "toolStarted", "toolEnded", "promptOpened", "usage", "promptSettled", "turnEnded"],
});
test("ACP retains each native refusal and never dispatches under rejected settings", async () => {
  const scene = await opened();
  await scene.act("open", { effort: "unknown", mode: "unknown" });
  await scene.act("input", { text: "must not run" });
  const failed = await scene.read(
    result(START, { sessionId: "other" }),
    line({ id: STEER, error: { message: "bad effort" } }),
    line({ id: SECOND, error: { message: "bad mode" } }),
  );
  expect(failed.facts.filter((f) => f.name === "configuration").map((f) => f.payload.status)).toEqual([
    { kind: "refused", words: "bad effort" },
    { kind: "refused", words: "bad mode" },
  ]);
  expect(last(failed.facts, "input").status).toBe("dropped");
  expect(failed.input.join("")).not.toContain("session/prompt");
  expect(methodOf(await scene.act("set_effort", { value: "high" }))).toBe("session/set_config_option");
  const accepted = await scene.read(result(SECOND + 1, {}));
  expect(last(accepted.facts, "configuration")).toMatchObject({
    key: "effort",
    status: "applied",
    desired: "high",
  });
  await scene.adapter.driver.close();
});

test("a plan that is now empty and a mode told without other settings are facts too", async () => {
  const scene = await opened();
  await scene.read(update({ sessionUpdate: "plan", entries: [{ content: "Look", status: "pending" }] }));
  expect(last(scene.facts, "plan")).toMatchObject({ steps: [{ title: "Look", status: "pending" }] });
  await scene.read(update({ sessionUpdate: "plan", entries: [] }));
  expect(last(scene.facts, "plan")).toMatchObject({ steps: [] });
  const configOptions = [{ id: "mode", currentValue: "plan" }];
  await scene.read(update({ sessionUpdate: "config_option_update", configOptions }));
  expect(last(scene.facts, "settings")).toEqual({ from: "program", mode: "plan" });
});
