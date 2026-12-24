import { expect, test } from "bun:test";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "../acp/acp-json.policy.ts";
import { notifyFrom, openCodexWorld, resultsOf, userLine } from "./_codex-events-world.ts";
import type { FakeRpc } from "./_codex-fake-rpc.ts";
import { createFakeCodex } from "./_codex-fake-server.ts";

/*
 * What a person sees of what Codex does that this session has no special drawing for: a step of a type it does not
 * know is drawn as a card named for its type and ends as its status says, a step it knows but finishes with a status
 * it does not know is shown failed, and a notice it does not know is written to the pipe's log. None of them is left
 * out unseen. Codex's app-server is the fake at the edge.
 */

const THREAD = "thread-1";
const TURN = "turn-1";

/** Codex's app-server, whose turn runs until the test ends it. */
function fakeCodex(): FakeRpc {
  return createFakeCodex((method) => {
    if (method === "thread/start") {
      return { kind: "result", result: { thread: { id: THREAD } } };
    }
    if (method === "turn/start") {
      return { kind: "result", result: { turn: { id: TURN, status: "inProgress" } } };
    }
    return { kind: "result", result: {} };
  });
}

function step(server: FakeRpc, method: "item/started" | "item/completed", entry: JsonRecord): void {
  notifyFrom(server, method, { threadId: THREAD, turnId: TURN, item: entry });
}

/** The tool results Desktop was shown, by the id of the step each ends. */
function toolResultsOf(emitted: readonly JsonRecord[]): readonly JsonRecord[] {
  return emitted
    .filter((frame) => frame.type === "user")
    .flatMap((frame) => arrayField(recordField(frame, "message"), "content").filter(isJsonRecord))
    .filter((block) => stringField(block, "type") === "tool_result");
}

test("a step or notice the session does not know is drawn or logged, and a step's unknown status shows it failed", async () => {
  const server = fakeCodex();
  const world = await openCodexWorld([server]);
  world.stdin.push(userLine("u-1", "Draw the architecture"));
  await waitUntil(() => server.calls.some((call) => call.method === "turn/start"), "the turn started");

  step(server, "item/started", { type: "holographRender", id: "step-1", tool: "holograph" });
  step(server, "item/completed", { type: "holographRender", id: "step-1", status: "completed" });
  step(server, "item/started", { type: "commandExecution", id: "step-2", command: "make diagram" });
  step(server, "item/completed", { type: "commandExecution", id: "step-2", status: "parked" });
  notifyFrom(server, "turn/hologram/updated", { threadId: THREAD, turnId: TURN });
  notifyFrom(server, "turn/completed", { threadId: THREAD, turn: { id: TURN, status: "completed" } });
  await waitUntil(() => resultsOf(world).length === 1, "the turn's result");
  world.stdin.end();
  await world.running;

  const shown = JSON.stringify(world.emitted);
  expect(shown).toContain("codex_holographRender");
  const [unknownStep, parkedStep] = toolResultsOf(world.emitted);
  expect(unknownStep?.is_error).not.toBe(true);
  expect(parkedStep?.is_error).toBe(true);
  expect(JSON.stringify(parkedStep)).toContain("parked");
  expect(world.logs.some((line) => line.includes("turn/hologram/updated"))).toBe(true);
});

test("a notice the session does not know is logged once for each method, so a streaming one cannot flood the log", async () => {
  const server = fakeCodex();
  const world = await openCodexWorld([server]);
  world.stdin.push(userLine("u-1", "Stream something new"));
  await waitUntil(() => server.calls.some((call) => call.method === "turn/start"), "the turn started");

  notifyFrom(server, "turn/hologram/updated", { threadId: THREAD, turnId: TURN });
  notifyFrom(server, "turn/hologram/updated", { threadId: THREAD, turnId: TURN });
  notifyFrom(server, "turn/echo/updated", { threadId: THREAD, turnId: TURN });
  notifyFrom(server, "turn/hologram/updated", { threadId: THREAD, turnId: TURN });
  notifyFrom(server, "turn/completed", { threadId: THREAD, turn: { id: TURN, status: "completed" } });
  await waitUntil(() => resultsOf(world).length === 1, "the turn's result");
  world.stdin.end();
  await world.running;

  const unknownLogs = world.logs.filter((line) => line.includes("a notice this session does not know"));
  expect(unknownLogs).toHaveLength(2);
  expect(unknownLogs.filter((line) => line.includes("turn/hologram/updated"))).toHaveLength(1);
  expect(unknownLogs.filter((line) => line.includes("turn/echo/updated"))).toHaveLength(1);
});

test("a warning from Codex is logged with what it said, also one sent as Codex opens its thread", async () => {
  const server = createFakeCodex((method, _params, self) => {
    if (method === "thread/start") {
      // Codex 0.170.0 warns in the same moment it answers `thread/start`, while the session is still starting it.
      notifyFrom(self, "warning", { threadId: null, message: "Under-development features enabled: goals" });
      return { kind: "result", result: { thread: { id: THREAD } } };
    }
    if (method === "turn/start") {
      return { kind: "result", result: { turn: { id: TURN, status: "inProgress" } } };
    }
    return { kind: "result", result: {} };
  });
  const world = await openCodexWorld([server]);
  world.stdin.push(userLine("u-1", "Warn me"));
  await waitUntil(() => server.calls.some((call) => call.method === "turn/start"), "the turn started");
  notifyFrom(server, "configWarning", { summary: "unknown key in config", details: "line 4: `goals`" });
  notifyFrom(server, "turn/completed", { threadId: THREAD, turn: { id: TURN, status: "completed" } });
  await waitUntil(() => resultsOf(world).length === 1, "the turn's result");
  world.stdin.end();
  await world.running;

  const warnings = world.logs.filter((line) => line.includes("Warning") || line.includes("warning"));
  expect(warnings.some((line) => line.includes("Under-development features enabled: goals"))).toBe(true);
  expect(warnings.some((line) => line.includes("unknown key in config line 4: `goals`"))).toBe(true);
});
