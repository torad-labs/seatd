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
function read(text: string): Fields {
  return { type: "USER_INPUT", content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` };
}
function step(content: string): Fields {
  return { type: "PLANNER_RESPONSE", content };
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
const TASK = update({ sessionUpdate: "tool_call", toolCallId: "job", name: "invoke_subagent" });
const DONE = update({ sessionUpdate: "tool_call_update", toolCallId: "job", status: "completed" });
const CONTEXT = 12;
const USAGE = update(Object.fromEntries([["seatd_context_tokens", CONTEXT]]));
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
test("ACP matches mixed transcript reads and keeps only the final reply behind a live card", async () => {
  const scene = await opened();
  expect(methodOf(await scene.act("input", { text: "brief" }, "opener"))).toBe("session/prompt");
  await scene.read(TASK, chunk("inter"));
  scene.transcript(read("brief"), step("intermediate"));
  await scene.act("steer", { turn: scene.turn, text: "later" }, "joined");
  scene.transcript(read("late"), read("later"));
  await scene.read(chunk("mediate  final"), USAGE, ASK);
  scene.transcript(step("final"));
  expect((await scene.act("input", { text: "queued" })).input).toEqual([]);
  expect((await scene.act("drain", { barrier: "transport" })).outcome).toBe("refused");
  expect((await scene.answer()).input).toEqual([
    line({ id: 1, result: { outcome: { outcome: "selected", optionId: "yes" } } }),
  ]);
  await scene.read(QUESTION);
  expect((await scene.act("question", { ...scene.prompt, answers: { key: "ok" } })).input).toEqual([
    line({ id: 2, result: { action: "accept", content: { key: "ok" } } }),
  ]);
  const next = await scene.read(result(START, { stopReason: "cancelled" }), result(STEER, END));
  expect(methodOf(next)).toBe("session/prompt");
  expect(last(scene.facts, "turnEnded")).toMatchObject({
    status: "succeeded",
    reply: "  final",
    contributors: ["joined"],
  });
  expect(scene.facts.filter((f) => f.evidence === "read").map((f) => f.payload.input)).toEqual([
    "opener",
    "joined",
  ]);
  expect(last(scene.facts, "usage")).toMatchObject({
    measurement: "context",
    unit: "tokens",
    mode: "snapshot",
    provenance: "seatd_context_tokens",
  });
  await scene.read(chunk("different"));
  scene.transcript(step("disagrees"));
  await scene.read(result(SECOND, END));
  expect(last(scene.facts, "turnEnded")).toMatchObject({ status: "incomplete", reply: null });
  expect((await scene.act("drain", { barrier: "settlement" })).outcome).toBe("accepted");
  scene.exit();
  expect((await scene.act("drain", { barrier: "handover" })).outcome).toBe("refused");
  await scene.read(DONE);
  expect((await scene.act("drain", { barrier: "handover" })).outcome).toBe("accepted");
  expect(await scene.verify()).toEqual({ ok: true, unchecked: [] });
});
test("ACP replacement retires the old card and task and returns only the unread steer", async () => {
  const scene = await opened();
  await scene.act("input", { text: "brief" }, "first");
  scene.transcript(read("brief"));
  await scene.act("steer", { turn: scene.turn, text: "unread" }, "again");
  await scene.read(USAGE, TASK, ASK);
  const stale = scene.prompt;
  scene.transcript({ ...step(""), status: "CANCELLED" });
  await scene.read(result(STEER, END));
  const retired = await scene.replace();
  expect(last(retired.facts, "promptSettled").outcome).toBe("lost");
  expect(last(retired.facts, "taskEnded").status).toBe("lost");
  expect(retired.facts.filter((f) => f.payload.status === "requeued").map((f) => f.payload.input)).toEqual([
    "again",
  ]);
  expect((await scene.adapter.driver.receive({ generation: 1, chunk: ASK + DONE })).facts).toEqual([]);
  const sent = await scene.read(result(1, {}), result(2, { sessionId: SESSION }));
  expect(sent.input.at(-1)).toContain("unread");
  await scene.read(ASK);
  expect((await scene.act("permission", { ...stale, decision: "allow" })).outcome).toBe("refused");
  await scene.answer();
  await scene.read(chunk("ok"), result(START, END));
  expect(last(scene.facts, "turnEnded").opener).toBe("again");
  scene.exit();
  expect((await scene.act("drain", { barrier: "settlement" })).outcome).toBe("accepted");
  expect((await scene.act("drain", { barrier: "handover" })).outcome).toBe("refused");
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
  await scene.read(TASK, DONE, USAGE, ASK);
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
  output: [TASK, DONE, ASK, USAGE, chunk("hello"), result(START, END)].join(""),
  names: ["taskStarted", "taskEnded", "promptOpened", "usage", "input", "promptSettled", "turnEnded"],
});

test("ACP holds a settled transcript reply for an open permission and isolates late prompt answers", async () => {
  const scene = await opened();
  await scene.act("input", { text: "first" });
  const turn = String(scene.turn);
  await scene.read(TASK, USAGE, chunk("reply"), ASK);
  scene.transcript(read("first"), step("reply"));
  await scene.act("input", { text: "next" });
  expect(scene.adapter.settled(1, turn).facts).toEqual([]);
  await scene.answer();
  const sent = scene.keep(scene.adapter.settled(1, turn));
  expect(last(sent.facts, "turnEnded").reply).toBe("reply");
  expect(methodOf(sent)).toBe("session/prompt");
  expect(scene.adapter.settled(1, turn).outcome).toBe("refused");
  expect((await scene.read(result(START, END))).facts).toEqual([]);
  const stop = await scene.act("interrupt", { turn: scene.turn });
  expect(methodOf(stop)).toBe("session/cancel");
  await scene.read(DONE, result(STEER, { stopReason: "cancelled" }));
  expect(last(scene.facts, "turnEnded").status).toBe("interrupted");
  scene.exit();
  await scene.act("drain", { barrier: "handover" });
  expect(await scene.verify()).toEqual({ ok: true, unchecked: [] });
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
