import { expect, test } from "bun:test";
import { findControlReply } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import { recordField, stringField, wireObject } from "../acp/acp-json.policy.ts";
import {
  type CodexEventsWorld,
  launchCodexWorld,
  notifyFrom,
  openCodexWorld,
  resultsOf,
  userLine,
} from "./_codex-events-world.ts";
import type { FakeRpc } from "./_codex-fake-rpc.ts";
import { createFakeCodex } from "./_codex-fake-server.ts";
import type { CodexAnswer } from "./codex-connection.types.ts";

/*
 * Nothing a Codex that the session let go of sent reaches the Codex that replaced it. The first Codex is lost while
 * its lines are still being read (a compaction it reported holds the reader on a rollout read); the session opens a
 * second Codex for the next message; then the reader goes on with the first Codex's lines. Desktop must be shown none
 * of them: no text drawn into the new turn, and no approval card whose answer would go to the new Codex under the old
 * Codex's request id. What a Codex asks while it is still being started, before its thread is open, is put to the
 * person all the same, since the thread may wait for the answer. Codex's app-servers are the fakes at the edge.
 */

const GHOST_APPROVAL_ID = 77;

/** The first Codex: on `turn/start` it reports a compaction, an approval request and text, then is gone. */
function codexLostMidTurn(): FakeRpc {
  return createFakeCodex((method, _params, self): CodexAnswer => {
    if (method === "thread/start") {
      return { kind: "result", result: { thread: { id: "thread-a" } } };
    }
    if (method === "thread/read") {
      return { kind: "result", result: { thread: { path: "/rollouts/thread-a.jsonl" } } };
    }
    if (method === "turn/start") {
      notifyFrom(self, "item/completed", {
        threadId: "thread-a",
        turnId: "turn-a",
        item: { id: "compact-1", type: "contextCompaction" },
      });
      self.emit({
        jsonrpc: "2.0",
        id: GHOST_APPROVAL_ID,
        method: "item/commandExecution/requestApproval",
        params: { threadId: "thread-a", turnId: "turn-a", itemId: "cmd-ghost", command: "rm -rf build" },
      });
      notifyFrom(self, "item/agentMessage/delta", {
        threadId: "thread-a",
        turnId: "turn-a",
        delta: "ghost text",
      });
      return { kind: "ended" };
    }
    return { kind: "result", result: {} };
  });
}

/** The Codex that replaces it, which goes on with the same thread: its turn runs until the test ends it. */
function codexReplacement(): FakeRpc {
  return createFakeCodex((method): CodexAnswer => {
    if (method === "thread/resume") {
      return { kind: "result", result: { thread: { id: "thread-a" } } };
    }
    if (method === "turn/start") {
      return { kind: "result", result: { turn: { id: "turn-b", status: "inProgress" } } };
    }
    return { kind: "result", result: {} };
  });
}

test("nothing a lost Codex sent reaches the Codex that replaced it, nor Desktop", async () => {
  const lost = codexLostMidTurn();
  const replacement = codexReplacement();
  const world = await openCodexWorld([lost, replacement]);
  world.stdin.push(userLine("u-1", "Build it"));
  await waitUntil(() => resultsOf(world).length === 1, "the first message failed with its Codex");
  world.stdin.push(userLine("u-2", "Try again"));
  await waitUntil(
    () => replacement.calls.some((call) => call.method === "turn/start"),
    "the new Codex working",
  );

  world.releaseRolloutRead("");
  await Bun.sleep(1);
  notifyFrom(replacement, "item/agentMessage/delta", {
    threadId: "thread-a",
    turnId: "turn-b",
    delta: "fresh text",
  });
  await waitUntil(() => JSON.stringify(world.emitted).includes("fresh text"), "the new Codex's text");

  const shown = JSON.stringify(world.emitted);
  expect(shown).not.toContain("ghost text");
  expect(shown).not.toContain("rm -rf build");
  expect(replacement.replies.some((reply) => reply.id === GHOST_APPROVAL_ID)).toBe(false);

  notifyFrom(replacement, "turn/completed", {
    threadId: "thread-a",
    turn: { id: "turn-b", status: "completed" },
  });
  await waitUntil(() => resultsOf(world).length === 2, "the new turn's result");
  world.stdin.end();
  await world.running;
});

const STARTUP_REQUEST_ID = 5;

/** A Codex whose connector asks for a sign-in while the thread opens, which goes on once `opens` lets it. */
function codexAskingAsItOpens(opens: (self: FakeRpc) => Promise<CodexAnswer>): FakeRpc {
  return createFakeCodex(async (method, _params, self): Promise<CodexAnswer> => {
    if (method === "thread/start") {
      self.emit({
        jsonrpc: "2.0",
        id: STARTUP_REQUEST_ID,
        method: "mcpServer/elicitation/request",
        params: { threadId: "thread-a", serverName: "docs", message: "Sign in to docs", mode: "form" },
      });
      return await opens(self);
    }
    return { kind: "result", result: {} };
  });
}

/** A session whose Codex is asking as it opens, and the id Desktop was asked by. */
async function askedAsItOpens(starting: FakeRpc): Promise<{
  readonly world: CodexEventsWorld;
  readonly questionId: string;
  /** What the person is asked. */
  readonly question: unknown;
}> {
  const world = launchCodexWorld([starting]);
  await waitUntil(
    () => world.emitted.some((line) => line.type === "control_request"),
    "the connector's question put to the person",
  );
  const asked = world.emitted.find((line) => line.type === "control_request");
  return {
    world,
    questionId: stringField(asked, "request_id") ?? "",
    question: recordField(asked, "request")?.message,
  };
}

test("what a connector asks while Codex opens its thread reaches the person, and their answer opens it", async () => {
  const starting = codexAskingAsItOpens(async (self) => {
    await waitUntil(() => self.replies.length > 0, "the startup request answered");
    return { kind: "result", result: { thread: { id: "thread-a" } } };
  });
  const { world, questionId, question } = await askedAsItOpens(starting);
  world.stdin.push({
    type: "control_response",
    response: {
      subtype: "success",
      response: { action: "accept", content: {} },
      ...wireObject([["request_id", questionId]]),
    },
  });
  await waitUntil(() => findControlReply(world.emitted, "init-1") !== undefined, "the session opened");
  world.stdin.end();
  await world.running;
  expect(question).toBe("Sign in to docs");
  expect(starting.replies).toEqual([{ id: STARTUP_REQUEST_ID, result: { action: "accept", content: {} } }]);
});

test("a question asked by a Codex that then fails to open does not stay on the person's screen", async () => {
  const fails = Promise.withResolvers<void>();
  const starting = codexAskingAsItOpens(async () => {
    await fails.promise;
    return { kind: "refused", code: -32_603, message: "no thread for you" };
  });
  const { world, questionId } = await askedAsItOpens(starting);
  fails.resolve();
  const withdrawn = (): readonly unknown[] =>
    world.emitted.filter((line) => line.type === "control_cancel_request").map((line) => line.request_id);
  await waitUntil(() => withdrawn().length > 0, "the question withdrawn");
  const withdrawnBeforeLeaving = withdrawn();
  world.stdin.end();
  await world.running;

  expect(withdrawnBeforeLeaving).toEqual([questionId]);
});
