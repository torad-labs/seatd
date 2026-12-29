import { expect, test } from "bun:test";
import { scriptedAgy, startingInTurn } from "./_acp-config-scene.ts";
import { controlLine, createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import { createFakeAgy, type FakeAgy, ROSTER_RESULT, updateOf } from "./_acp-fake-connection.ts";
import { createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { readOwnMcpServers } from "./acp-own-mcp.adapter.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Resilience tests for hung-cancel timeout detachment, own-MCP invalid JSON parsing, and failed catalog readback
 * in `seatd-pipe --agy`.
 */

const SHORT_CANCEL_TIMEOUT_MS = 30;

/** An `agy` that says its reply and never ends the turn; `onPrompt` is called as it is given each prompt. */
function hungAgy(hungPrompt: Promise<AgentAnswer>, onPrompt: () => void): FakeAgy {
  return createFakeAgy((method, _params, self) => {
    if (method === "open") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "prompt") {
      onPrompt();
      self.emit(updateOf({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } }));
      return hungPrompt;
    }
    return { kind: "result", result: {} };
  });
}

test("detaches hung agy when cancelling held prompt times out and auto-revives for next turn", async () => {
  const hungPrompt = Promise.withResolvers<AgentAnswer>();
  let firstPrompts = 0;
  const firstAgy = hungAgy(hungPrompt.promise, (): void => {
    firstPrompts += 1;
  });
  const secondAgy = scriptedAgy();
  const wakeup = createFakeWakeupWatch();
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy: firstAgy,
    wakeupWatch: wakeup.port,
  });
  const deps = {
    ...startingInTurn(harness, [firstAgy, secondAgy]),
    replySettleMs: 1,
    cancelTimeoutMs: SHORT_CANCEL_TIMEOUT_MS,
  };
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Turn 1" } });
  await waitUntil(() => firstPrompts === 1);
  wakeup.emit({ kind: "user_input" });
  wakeup.emit({ kind: "planner", thinking: "", content: "Done.", toolCalls: [], usage: undefined });
  await waitUntil(() => harness.emitted.filter((line) => line.type === "result").length === 1);
  stdin.push({ type: "user", uuid: "u-now", priority: "now", message: { role: "user", content: "Urgent" } });
  await waitUntil(() => harness.emitted.filter((line) => line.type === "result").length === 2);
  stdin.end();
  await running;

  const isOpen = (call: FakeAgy["calls"][number]): boolean =>
    call.method === "open" || call.method === "reopen";
  expect(secondAgy.calls.filter(isOpen)).toHaveLength(1);
  expect(secondAgy.calls.filter((call) => call.method === "prompt")).toHaveLength(1);
});

test("readOwnMcpServers returns undefined without logging contents and readMcpStatus never reports connected on catalog error", async () => {
  const logged: string[] = [];
  const secretToken = "sk-top-secret-token";
  const parsed = await readOwnMcpServers(
    { readMcpConfig: () => Promise.resolve(`{ "broken": "${secretToken}`) },
    undefined,
    (line: string): void => {
      logged.push(line);
    },
  );
  expect(parsed).toBeUndefined();
  expect(logged).toHaveLength(1);
  expect(logged[0]).not.toContain(secretToken);

  const agy = scriptedAgy();
  const harness = createSessionHarness({ argv: ["--model=claude-antigravity--gem-4-neon"], agy });
  const stdin = createLineStream();
  const running = runAcpSession(
    { ...harness.deps, readAgyCatalog: () => Promise.reject(new Error("catalog unreadable")) },
    stdin.iterable,
  );
  stdin.push(
    controlLine("init-1", {
      subtype: "initialize",
      mcpServers: wireObject([["ext", { type: "http", url: "https://example.test/mcp" }]]),
    }),
  );
  stdin.push(controlLine("status-1", { subtype: "mcp_status" }));
  stdin.end();
  await running;

  const body = recordField(
    recordField(findControlReply(harness.emitted, "status-1"), "response"),
    "response",
  );
  const rows = arrayField(body, "mcpServers").filter(isJsonRecord);
  const extRow = rows.find((row) => stringField(row, "name") === "ext");
  expect(extRow?.status).not.toBe("connected");
});
