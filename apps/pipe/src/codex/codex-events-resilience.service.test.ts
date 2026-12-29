import { expect, test } from "bun:test";
import { createLineStream } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { notifyFrom, openCodexWorld, resultsOf, userLine } from "./_codex-events-world.ts";
import type { FakeRpc } from "./_codex-fake-rpc.ts";
import { createFakeCodex, oneTurnCodex } from "./_codex-fake-server.ts";
import { codexDeps } from "./_codex-session-deps.ts";
import type { CodexRpc } from "./codex-connection.types.ts";
import { runCodexSession } from "./codex-session.service.ts";

/*
 * Resilience tests for Codex incoming events: `detachDeadCodexSession` always closes the child connection (including
 * on rollout I/O errors during compaction), and stale `turn/completed` notifications with a mismatched `turnId` are
 * ignored.
 */

function trackClose(codex: FakeRpc): { readonly connection: CodexRpc; closeCount(): number } {
  const counts = { closed: 0 };
  return {
    connection: {
      ...codex.connection,
      close: (): void => {
        counts.closed += 1;
        codex.connection.close();
      },
    },
    closeCount: (): number => counts.closed,
  };
}

test("rollout I/O error during compaction detaches the dead session and always closes its connection", async () => {
  const firstCodex = createFakeCodex((method) => {
    if (method === "thread/start") {
      return { kind: "result", result: { thread: { id: "thread-1" } } };
    }
    if (method === "thread/read") {
      return { kind: "result", result: { thread: { id: "thread-1", path: "/tmp/rollout.jsonl" } } };
    }
    if (method === "turn/start") {
      return { kind: "result", result: { turn: { id: "turn-1" } } };
    }
    return { kind: "result", result: {} };
  });
  const trackedFirst = trackClose(firstCodex);
  const secondCodex = createFakeCodex((method, _params, self) => {
    if (method === "thread/start" || method === "thread/resume") {
      return { kind: "result", result: { thread: { id: "thread-2" } } };
    }
    if (method === "turn/start") {
      self.emit({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { turn: { id: "turn-2", status: "completed" } },
      });
      return { kind: "result", result: { turn: { id: "turn-2" } } };
    }
    return { kind: "result", result: {} };
  });
  const connections: CodexRpc[] = [trackedFirst.connection, secondCodex.connection];
  let starts = 0;
  const emitted: JsonRecord[] = [];
  const logs: string[] = [];
  const deps = codexDeps(emitted, {
    log: (line: string): void => {
      logs.push(line);
    },
    startCodex: () => {
      starts += 1;
      return Promise.resolve({ connection: connections.shift(), reason: "unavailable" });
    },
    readRolloutTail: () => Promise.reject(new Error("EIO rollout read")),
  });
  const stdin = createLineStream();
  const running = runCodexSession(deps, stdin.iterable);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Compact me" } });
  await waitUntil(() => firstCodex.calls.some((call) => call.method === "turn/start"));
  firstCodex.emit({
    jsonrpc: "2.0",
    method: "item/completed",
    params: { turnId: "turn-1", item: { id: "cmp-1", type: "contextCompaction" } },
  });
  await waitUntil(() => emitted.filter((line) => line.type === "result").length === 1);
  expect(trackedFirst.closeCount()).toBeGreaterThanOrEqual(1);
  expect(logs.some((line) => line.includes("EIO rollout read"))).toBe(true);

  stdin.push({ type: "user", uuid: "u-2", message: { role: "user", content: "Next turn" } });
  await waitUntil(() => emitted.filter((line) => line.type === "result").length === 2);
  stdin.end();
  await running;
  expect(starts).toBe(2);
  expect(emitted.filter((line) => line.type === "result")[1]?.is_error).toBe(false);
});

test("a stale completion leaves the current turn open until its own completion", async () => {
  const codex = oneTurnCodex();
  const world = await openCodexWorld([codex]);
  world.stdin.push(userLine("u-1", "Long run"));
  await waitUntil(() => codex.hasStarted("turn-1"), "the turn started");

  notifyFrom(codex, "turn/completed", { turn: { id: "turn-stale", status: "interrupted" } });
  await Bun.sleep(0);
  expect(resultsOf(world)).toEqual([]);

  notifyFrom(codex, "turn/completed", { turn: { id: "turn-1", status: "completed" } });
  await waitUntil(() => resultsOf(world).length > 0, "the turn over");
  world.stdin.end();
  await world.running;

  expect(resultsOf(world).map((line) => [line.is_error, line.stop_reason])).toEqual([[false, "end_turn"]]);
});
