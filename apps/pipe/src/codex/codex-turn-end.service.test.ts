import { expect, test } from "bun:test";
import { controlLine } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { stringField } from "../acp/acp-json.policy.ts";
import { notifyFrom, openCodexWorld, resultsOf, userLine } from "./_codex-events-world.ts";
import type { FakeRpc } from "./_codex-fake-rpc.ts";
import { createFakeCodex } from "./_codex-fake-server.ts";
import type { CodexAnswer } from "./codex-connection.types.ts";

/*
 * How a Codex turn ends, as Desktop is shown it. Every status Codex 0.170.0 can give a turn has its own answer, and
 * a status the session does not know is never a success: a failed turn is shown failed whether or not Codex said why,
 * and Codex's `error` notice is the reason when the turn carries none. A turn ends only on the completion that names
 * it: a completion for another turn, or one naming no turn, ends nothing, even while the turn is still starting. Codex's
 * app-server is the fake at the edge.
 */

const THREAD = "thread-1";

/** Codex's app-server; `onTurnStart` says what it does with each `turn/start` before answering it. */
function fakeCodex(onTurnStart: (server: FakeRpc) => Promise<CodexAnswer> | CodexAnswer): FakeRpc {
  return createFakeCodex((method, _params, self) => {
    if (method === "thread/start") {
      return { kind: "result", result: { thread: { id: THREAD } } };
    }
    if (method === "turn/start") {
      return onTurnStart(self);
    }
    return { kind: "result", result: {} };
  });
}

function turnAnswer(turnId: string): CodexAnswer {
  return { kind: "result", result: { turn: { id: turnId, status: "inProgress" } } };
}

function completion(server: FakeRpc, turn: JsonRecord): void {
  notifyFrom(server, "turn/completed", { threadId: THREAD, turn });
}

/** Runs one message on a Codex that ends its turn with `turn`, and returns the result Desktop is shown. */
async function resultOfTurnEndedAs(
  turn: JsonRecord,
  before?: (server: FakeRpc) => void,
): Promise<JsonRecord> {
  const server = fakeCodex((self) => {
    before?.(self);
    completion(self, { id: "turn-1", ...turn });
    return turnAnswer("turn-1");
  });
  const world = await openCodexWorld([server]);
  world.stdin.push(userLine("u-1", "Run the migration"));
  await waitUntil(() => resultsOf(world).length === 1, "the turn's result");
  world.stdin.end();
  await world.running;
  const [result] = resultsOf(world);
  return result ?? {};
}

test("a turn Codex ends as failed is shown failed, with Codex's reason or a plain one", async () => {
  const withReason = await resultOfTurnEndedAs({ status: "failed", error: { message: "quota exceeded" } });
  const withoutReason = await resultOfTurnEndedAs({ status: "failed", error: null });

  expect(withReason.is_error).toBe(true);
  expect(stringField(withReason, "result")).toBe("quota exceeded");
  expect(withoutReason.is_error).toBe(true);
  expect(stringField(withoutReason, "result")).toContain("failed");
});

test("a failed turn without a reason carries the reason Codex's error notice gave", async () => {
  const result = await resultOfTurnEndedAs({ status: "failed", error: null }, (server) => {
    notifyFrom(server, "error", {
      threadId: THREAD,
      turnId: "turn-1",
      willRetry: false,
      error: { message: "the model is overloaded" },
    });
  });

  expect(result.is_error).toBe(true);
  expect(stringField(result, "result")).toBe("the model is overloaded");
});

test("a status the session does not know, or a turn still in progress, is never shown as a success", async () => {
  const unknown = await resultOfTurnEndedAs({ status: "paused" });
  const inProgress = await resultOfTurnEndedAs({ status: "inProgress" });
  const completed = await resultOfTurnEndedAs({ status: "completed" });

  expect(unknown.is_error).toBe(true);
  expect(stringField(unknown, "result")).toContain("paused");
  expect(inProgress.is_error).toBe(true);
  expect(completed.is_error).toBe(false);
});

test("a completion for another turn, or naming none, ends nothing, even while the turn is starting", async () => {
  const answered = Promise.withResolvers<void>();
  const server = fakeCodex(async (self) => {
    completion(self, { id: "turn-other", status: "completed" });
    await answered.promise;
    return turnAnswer("turn-1");
  });
  const world = await openCodexWorld([server]);
  world.stdin.push(userLine("u-1", "Run the migration"));
  await waitUntil(() => server.calls.some((call) => call.method === "turn/start"), "the turn started");
  await Bun.sleep(1);
  answered.resolve();
  completion(server, { status: "completed" });
  notifyFrom(server, "item/agentMessage/delta", {
    threadId: THREAD,
    turnId: "turn-1",
    delta: "still working",
  });
  await waitUntil(() => JSON.stringify(world.emitted).includes("still working"), "the turn still drawn");

  expect(resultsOf(world)).toEqual([]);

  completion(server, { id: "turn-1", status: "completed" });
  await waitUntil(() => resultsOf(world).length === 1, "the turn's own result");
  world.stdin.end();
  await world.running;
  expect(resultsOf(world)[0]?.is_error).toBe(false);
});

test("a completion for this turn that comes before Codex answers turn/start ends the turn once it is answered", async () => {
  const server = fakeCodex((self) => {
    completion(self, { id: "turn-1", status: "completed" });
    return turnAnswer("turn-1");
  });
  const world = await openCodexWorld([server]);
  world.stdin.push(userLine("u-1", "Run the migration"));
  await waitUntil(() => resultsOf(world).length === 1, "the turn's result");
  world.stdin.end();
  await world.running;

  expect(resultsOf(world)[0]?.is_error).toBe(false);
});

test("a turn the person stops after Codex's error notice ends interrupted, not failed by the notice", async () => {
  const server = fakeCodex(() => turnAnswer("turn-1"));
  const world = await openCodexWorld([server]);
  world.stdin.push(userLine("u-1", "Run the migration"));
  await waitUntil(() => server.calls.some((call) => call.method === "turn/start"), "the turn started");
  notifyFrom(server, "error", {
    threadId: THREAD,
    turnId: "turn-1",
    willRetry: false,
    error: { message: "the model is overloaded" },
  });
  world.stdin.push(controlLine("stop", { subtype: "interrupt" }));
  await waitUntil(() => server.calls.some((call) => call.method === "turn/interrupt"), "the turn stopped");
  completion(server, { id: "turn-1", status: "interrupted", error: null });
  await waitUntil(() => resultsOf(world).length === 1, "the turn's result");
  world.stdin.end();
  await world.running;

  // Claude Code's interrupted turn (#90): the notice's reason is not why the turn ended, so it is not named.
  const [result] = resultsOf(world);
  expect(result?.subtype).toBe("error_during_execution");
  expect(result?.is_error).toBe(true);
  expect(result?.errors).toEqual(["[ede_diagnostic] interrupted"]);
  expect(result?.terminal_reason).toBe("aborted_streaming");
  expect(result?.stop_reason).toBe("cancelled");
});
