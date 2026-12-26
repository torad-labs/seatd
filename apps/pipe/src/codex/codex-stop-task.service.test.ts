import { expect, test } from "bun:test";
import { controlLine, createLineStream, findControlReply } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { parseClaudeArgs } from "../acp/acp-args.policy.ts";
import { wireObject } from "../acp/acp-json.policy.ts";
import { createFakeCodex } from "./_codex-fake-server.ts";
import type { CodexSessionDeps } from "./codex.types.ts";
import { CODEX_MODEL_PREFIX } from "./codex-protocol.policy.ts";
import { runCodexSession } from "./codex-session.service.ts";

/*
 * Desktop's `stop_task` on Codex. Codex's app-server stops a turn's work only as a whole, so a task of the
 * running turn is refused as Claude Code refuses a request it does not serve, `unsupported_request` with why, and the task goes on;
 * a task that is not running is answered as not found. Codex's app-server is the fake at the edge.
 */

function codexDeps(emitted: JsonRecord[], codex: ReturnType<typeof createFakeCodex>): CodexSessionDeps {
  let seq = 0;
  return {
    cwd: "/workspace/project",
    prefix: CODEX_MODEL_PREFIX,
    realFolderOf: (path: string): string => path,
    moveSession: (): void => undefined,
    launch: parseClaudeArgs(["--model=claude-oai--6.2-sol", "--session-id=desktop-codex-stop"]),
    now: () => Date.now(),
    uuid: (): string => {
      seq += 1;
      return `c-${seq}`;
    },
    writeLine: (line: JsonRecord): void => {
      emitted.push(line);
    },
    log: (): void => undefined,
    startCodex: () => Promise.resolve({ connection: codex.connection, reason: "" }),
    startSdkBridge: () =>
      Promise.resolve({ urlPrefix: "http://127.0.0.1:1/mcp", token: "t", close: (): void => undefined }),
    openTranscript: () => ({
      readExisting: () => Promise.resolve(undefined),
      appendLine: (): Promise<void> => Promise.resolve(),
    }),
    openSessionRecord: () => ({ write: () => Promise.resolve(), remove: () => Promise.resolve() }),
  };
}

/** Codex's app-server, starting one command that runs until the test ends it. */
function fakeCodexRunningCommand(): ReturnType<typeof createFakeCodex> {
  return createFakeCodex((method, _params, self) => {
    if (method === "initialize") {
      return { kind: "result", result: { userAgent: "codex/0.170.0" } };
    }
    if (method === "thread/start") {
      return { kind: "result", result: { thread: { id: "thread-1" } } };
    }
    if (method === "turn/start") {
      setTimeout(() => {
        self.emit({
          jsonrpc: "2.0",
          method: "item/started",
          params: { item: { id: "cmd-1", type: "commandExecution", command: "bun test" } },
        });
      }, 0);
      return { kind: "result", result: { turn: { id: "turn-1" } } };
    }
    return { kind: "result", result: {} };
  });
}

test("a running Codex task is refused as unsupported with why, and one not running as not found", async () => {
  const codex = fakeCodexRunningCommand();
  const emitted: JsonRecord[] = [];
  const stdin = createLineStream();
  const running = runCodexSession(codexDeps(emitted, codex), stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Run the tests" } });
  await waitUntil(() => emitted.some((line) => line.subtype === "task_started"));
  stdin.push(
    controlLine(
      "stop-1",
      wireObject([
        ["subtype", "stop_task"],
        ["task_id", "cmd-1"],
      ]),
    ),
  );
  stdin.push(
    controlLine(
      "stop-2",
      wireObject([
        ["subtype", "stop_task"],
        ["task_id", "gone"],
      ]),
    ),
  );
  await waitUntil(() => findControlReply(emitted, "stop-2") !== undefined);
  codex.emit({
    jsonrpc: "2.0",
    method: "item/completed",
    params: { item: { id: "cmd-1", type: "commandExecution", status: "completed", aggregatedOutput: "ok" } },
  });
  codex.emit({
    jsonrpc: "2.0",
    method: "turn/completed",
    params: { turn: { id: "turn-1", status: "completed" } },
  });
  stdin.end();
  await running;
  const refusal = findControlReply(emitted, "stop-1");
  expect(refusal).toMatchObject({
    response: { subtype: "error", error: expect.stringContaining("interrupt the turn instead") },
  });
  expect(JSON.stringify(refusal)).toContain("unsupported_request");
  expect(findControlReply(emitted, "stop-2")).toMatchObject({
    response: { subtype: "error", error: "stop_task: no running task gone" },
  });
  expect(emitted.some((line) => line.subtype === "task_notification" && line.status === "stopped")).toBe(
    false,
  );
});
