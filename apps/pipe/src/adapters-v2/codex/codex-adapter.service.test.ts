import { expect, test } from "bun:test";
import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { last, line, methodOf, OPTIONS, result, rpcContract, Scene } from "../acp/rpc-adapter.contract.ts";

import { createCodexAdapter } from "./codex-adapter.service.ts";

const OPEN = 3;
const START = 4;
const STEER = 5;
const NEXT = 6;
const STOP = 7;
const THREAD = "thread";
const TURN = "native";
function notice(method: string, fields: Fields = {}, turnId = TURN): string {
  return line({ method, params: { threadId: THREAD, turnId, ...fields } });
}
function named(id: number, native = TURN): string {
  return result(id, { turn: { id: native } });
}
function completed(id = TURN, status = "completed"): string {
  return notice("turn/completed", { turn: { id, status } }, id);
}
function request(method: string): string {
  return line({
    method,
    id: "ask",
    params: { threadId: THREAD, turnId: TURN, itemId: "call", questions: [{ id: "q" }] },
  });
}
const BEGIN = notice("turn/started", { turn: { id: TURN } });
const ASK = request("item/commandExecution/requestApproval");
const FILE = request("item/fileChange/requestApproval");
const QUESTION = request("item/tool/requestUserInput");
const TASK = notice("item/started", { item: { type: "commandExecution", id: "job" } });
const DONE = notice("item/completed", { item: { type: "commandExecution", id: "job", status: "completed" } });
const USAGE = notice("thread/tokenUsage/updated", {
  tokenUsage: { last: { inputTokens: 4, outputTokens: 2 }, total: { totalTokens: 12 } },
});
async function opened(): Promise<Scene> {
  const scene = new Scene(createCodexAdapter(OPTIONS));
  if (methodOf(await scene.start()) !== "initialize") {
    throw new Error("missing initialize");
  }
  const hello = await scene.read(result(1, {}));
  if (
    hello.input[0]?.includes("initialized") !== true ||
    methodOf(hello) !== "model/list" ||
    methodOf(await scene.read(result(2, {}))) !== "thread/start"
  ) {
    throw new Error("incomplete handshake");
  }
  await scene.read(result(OPEN, { thread: { id: THREAD } }));
  return scene;
}
async function approval(scene: Scene): Promise<readonly string[]> {
  await scene.read(ASK);
  const queued = await scene.act("input", { text: "queued" });
  await scene.refuse("drain", { barrier: "transport" });
  const command = await scene.answer();
  await scene.read(FILE);
  const file = await scene.act("permission", { ...scene.prompt, decision: "deny" });
  await scene.read(QUESTION);
  await scene.refuse("question", { ...scene.prompt, answers: { wrong: "value" } });
  const answer = await scene.act("question", { ...scene.prompt, answers: { q: "yes" } });
  return [...queued.input, ...command.input, ...file.input, ...answer.input];
}
test("Codex binds early notices, steers and queued input and waits for a causal stop", async () => {
  const scene = await opened();
  expect(methodOf(await scene.act("input", { text: "start" }, "first"))).toBe("turn/start");
  await scene.read(
    completed("stale"),
    BEGIN,
    named(START),
    TASK,
    USAGE,
    notice("item/agentMessage/delta", { delta: "intermediate" }),
  );
  const steer = await scene.act("steer", { text: "join", turn: scene.turn }, "joined");
  expect(methodOf(steer)).toBe("turn/steer");
  expect(steer.input[0]).toContain('"expectedTurnId":"native"');
  await scene.read(
    result(STEER, { turnId: TURN }),
    notice("item/agentMessage/delta", { delta: "the " }),
    notice("item/agentMessage/delta", { delta: "answer" }),
  );
  expect(await approval(scene)).toEqual([
    line({ id: "ask", result: { decision: "accept" } }),
    line({ id: "ask", result: { decision: "decline" } }),
    line({ id: "ask", result: { answers: { q: { answers: ["yes"] } } } }),
  ]);
  const next = await scene.read(completed());
  expect(last(next.facts, "turnEnded")).toMatchObject({
    opener: "first",
    contributors: ["joined"],
    reply: "the answer",
  });
  expect(methodOf(next)).toBe("turn/start");
  expect((await scene.act("interrupt", { turn: scene.turn })).input).toEqual([]);
  await scene.read(named(NEXT, "second"), completed());
  const interrupt = await scene.read(notice("turn/started", { turn: { id: "second" } }, "second"));
  expect(methodOf(interrupt)).toBe("turn/interrupt");
  expect((await scene.read(result(STOP, {}))).facts).toEqual([]);
  expect((await scene.act("drain", { barrier: "settlement" })).outcome).toBe("refused");
  const end = await scene.read(completed("second", "interrupted"));
  expect(end.facts.map((f) => f.name)).toEqual(["interruptAcknowledged", "turnEnded"]);
  expect(last(end.facts, "turnEnded").status).toBe("interrupted");
  expect((await scene.act("drain", { barrier: "settlement" })).outcome).toBe("accepted");
  scene.exit();
  expect((await scene.act("drain", { barrier: "handover" })).outcome).toBe("refused");
  await scene.read(DONE);
  expect((await scene.act("drain", { barrier: "handover" })).outcome).toBe("accepted");
  expect(await scene.verify()).toEqual({ ok: true, unchecked: [] });
});
test("Codex setup is silent, failure keeps the original thread and an early named completion wins", async () => {
  const scene = await opened();
  await scene.act("open", { setup: "hidden", model: "other" });
  const setup = await scene.read(result(START, { thread: { id: "candidate" } }));
  expect(methodOf(setup)).toBe("turn/start");
  const hidden = { threadId: "candidate", turnId: "hidden" };
  const failed = await scene.read(
    named(STEER, "hidden"),
    notice("item/agentMessage/delta", { ...hidden, delta: "do not draw" }),
    notice("turn/completed", { ...hidden, turn: { id: "hidden", status: "failed" } }),
  );
  expect(failed.facts.map((f) => f.name)).toEqual(["session"]);
  expect(last(failed.facts, "session")).toMatchObject({ status: "failed", retained: THREAD });
  const sent = await scene.act("input", { text: "visible" });
  expect(sent.input[0]).toContain('"threadId":"thread"');
  await scene.read(BEGIN, TASK, DONE, ASK, USAGE, named(NEXT));
  await scene.answer();
  await scene.read(notice("item/agentMessage/delta", { delta: "visible" }), completed());
  expect(last(scene.facts, "turnEnded").reply).toBe("visible");
  await scene.act("input", { text: "early" });
  await scene.read(completed("old"), completed("early"), named(STOP, "early"));
  expect(last(scene.facts, "turnEnded")).toMatchObject({ reply: "", status: "succeeded" });
  scene.exit();
  await scene.act("drain", { barrier: "handover" });
  expect(await scene.verify()).toEqual({ ok: true, unchecked: [] });
});
test("Codex replacement isolates reused turn and request ids, loses open jobs and leaves a dispatched steer uncertain", async () => {
  const scene = await opened();
  await scene.act("input", { text: "first" });
  await scene.read(named(START), BEGIN, TASK, USAGE);
  await scene.act("steer", { turn: scene.turn, text: "deferred" }, "again");
  await scene.read(ASK);
  const stale = scene.prompt;
  const replaced = await scene.replace();
  expect(last(replaced.facts, "promptSettled").outcome).toBe("lost");
  expect(last(replaced.facts, "taskEnded").status).toBe("lost");
  expect(last(replaced.facts, "turnEnded").status).toBe("replaced");
  expect(last(replaced.facts, "turnEnded").unconfirmed).toEqual(["again"]);
  const next = await scene.read(result(1, {}), result(2, {}), result(OPEN, { thread: { id: THREAD } }));
  expect(next.input.join("")).not.toContain("deferred");
  await scene.act("input", { text: "fresh" }, "fresh");
  await scene.read(named(START), BEGIN, ASK);
  expect((await scene.adapter.driver.receive({ generation: 1, chunk: completed() + DONE })).facts).toEqual(
    [],
  );
  expect((await scene.act("permission", { ...stale, decision: "allow" })).outcome).toBe("refused");
  await scene.answer();
  await scene.read(completed());
  expect(last(scene.facts, "turnEnded").opener).toBe("fresh");
  scene.exit();
  expect((await scene.act("drain", { barrier: "handover" })).outcome).toBe("refused");
  await scene.act("drain", { barrier: "transport" });
  expect(await scene.verify()).toEqual({ ok: true, unchecked: [] });
});
rpcContract("Codex", {
  create: () => createCodexAdapter(OPTIONS),
  handshake: [result(1, {}), result(2, {}), result(OPEN, { thread: { id: THREAD } })],
  input: line({
    id: START,
    method: "turn/start",
    params: { threadId: THREAD, input: [{ type: "text", text: "hello" }], approvalPolicy: "on-request" },
  }),
  output: [named(START), BEGIN, TASK, DONE, ASK, USAGE, completed()].join(""),
  names: [
    "input",
    "taskStarted",
    "taskEnded",
    "promptOpened",
    "usage",
    "usage",
    "promptSettled",
    "turnEnded",
  ],
});

test("Codex input stopped before readiness waits for the next turn and prevents settlement", async () => {
  const scene = new Scene(createCodexAdapter(OPTIONS));
  await scene.start();
  await scene.act("input", { text: "first" }, "before");
  expect((await scene.act("stop_queued", { input: "before" })).outcome).toBe("accepted");
  await scene.read(result(1, {}), result(2, {}), result(OPEN, { thread: { id: THREAD } }));
  expect((await scene.act("drain", { barrier: "transport" })).outcome).toBe("accepted");
  expect((await scene.act("drain", { barrier: "settlement" })).outcome).toBe("refused");
  const sent = await scene.act("input", { text: "second" }, "after");
  expect(sent.input[0]).toContain(
    JSON.stringify([
      { type: "text", text: "first" },
      { type: "text", text: "[Request interrupted by user]" },
      { type: "text", text: "second" },
    ]),
  );
  await scene.read(named(START), BEGIN, ASK, USAGE, TASK, DONE);
  await scene.answer();
  await scene.read(completed());
  expect(last(scene.facts, "turnEnded")).toMatchObject({ opener: "after", contributors: ["before"] });
  scene.exit();
  expect(await scene.verify()).toEqual({ ok: true, unchecked: [] });
});
