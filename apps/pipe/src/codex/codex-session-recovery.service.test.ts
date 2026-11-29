import { expect, test } from "bun:test";
import { controlLine, createFakeAgy, createLineStream, type FakeAgy } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { AcpMcpServer, AcpSessionMapping, JsonRecord } from "../acp/acp.types.ts";
import { parseClaudeArgs } from "../acp/acp-args.policy.ts";
import type { CodexSessionDeps, CodexStartOptions } from "./codex.types.ts";
import { CODEX_MODEL_PREFIX } from "./codex-protocol.policy.ts";
import { runCodexSession } from "./codex-session.service.ts";

/*
 * Crash-recovery tests for `seatd-pipe --codex`: when `codex app-server` exits unexpectedly between turns, the bridge
 * detaches the dead connection and respawns with preserved MCP servers + `thread/resume` on the next user turn.
 */

const CLOCK_START = 1_700_000_000_000;
const CLOCK_STEP = 50;

function createResumableFakeCodex(turnId: string): FakeAgy {
  return createFakeAgy((method, _params, self) => {
    if (method === "initialize") {
      return { kind: "result", result: { userAgent: "codex/0.170.0" } };
    }
    if (method === "model/list") {
      return {
        kind: "result",
        result: {
          data: [
            {
              id: "gpt-6.2-sol",
              model: "gpt-6.2-sol",
              displayName: "GPT-6.2-Sol",
              isDefault: true,
              supportedReasoningEfforts: [{ reasoningEffort: "medium" }],
            },
          ],
        },
      };
    }
    if (method === "thread/start" || method === "thread/resume") {
      return { kind: "result", result: { thread: { id: "thread-codex-1" } } };
    }
    if (method === "turn/start") {
      self.emit({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { delta: "Recovered." } });
      self.emit({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { turn: { id: turnId, status: "completed" } },
      });
      return { kind: "result", result: { turn: { id: turnId } } };
    }
    return { kind: "result", result: {} };
  });
}

function createRecoveryDeps(
  onStart: (start: CodexStartOptions) => FakeAgy,
  emitted: JsonRecord[],
): CodexSessionDeps {
  const mappings = new Map<string, AcpSessionMapping>();
  let seq = 0;
  let clock = CLOCK_START;
  const deps: CodexSessionDeps = {
    cwd: "/workspace/project",
    prefix: CODEX_MODEL_PREFIX,
    launch: parseClaudeArgs(["--model=claude-oai--6.2-sol", "--session-id=desktop-codex-recover"]),
    now: () => {
      clock += CLOCK_STEP;
      return clock;
    },
    uuid: () => {
      seq += 1;
      return `c-${seq}`;
    },
    writeLine: (line: JsonRecord): void => {
      emitted.push(line);
    },
    log: (): void => undefined,
    startCodex: (start: CodexStartOptions) =>
      Promise.resolve({ connection: onStart(start).connection, reason: "" }),
    startSdkBridge: () =>
      Promise.resolve({
        urlPrefix: "http://127.0.0.1:42000/mcp",
        token: "codex-bridge-token",
        close: (): void => undefined,
      }),
    openTranscript: () => ({
      readExisting: () => Promise.resolve(undefined),
      appendLine: () => Promise.resolve(),
    }),
    openSessionRecord: () => ({ write: () => Promise.resolve(), remove: () => Promise.resolve() }),
    sessionMap: {
      read: (id: string) => Promise.resolve(mappings.get(id)),
      write: (id: string, mapping: AcpSessionMapping): Promise<void> => {
        mappings.set(id, mapping);
        return Promise.resolve();
      },
    },
  };
  return deps;
}

test("recovers after codex app-server exits unexpectedly by respawning with MCP servers and calling thread/resume", async () => {
  const firstCodex = createResumableFakeCodex("turn-1");
  const secondCodex = createResumableFakeCodex("turn-2");
  const starts: (readonly AcpMcpServer[])[] = [];
  const emitted: JsonRecord[] = [];
  const deps = createRecoveryDeps((start) => {
    starts.push(start.mcpServers);
    if (starts.length === 1) {
      return firstCodex;
    }
    return secondCodex;
  }, emitted);
  const stdin = createLineStream();
  const running = runCodexSession(deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize", sdkMcpServers: ["ccd_session"] }));
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "First turn" } });
  await waitUntil(() => emitted.filter((line) => line.type === "result").length === 1);

  firstCodex.closeIncoming();
  await Promise.resolve();
  await Promise.resolve();

  stdin.push({ type: "user", uuid: "u-2", message: { role: "user", content: "Second turn" } });
  await waitUntil(() => emitted.filter((line) => line.type === "result").length === 2);
  stdin.end();
  await running;

  expect(starts).toHaveLength(2);
  expect(starts[1]?.map((server) => server.name)).toEqual(["ccd_session"]);
  expect(secondCodex.calls.some((call) => call.method === "thread/start")).toBe(false);
  expect(secondCodex.calls.find((call) => call.method === "thread/resume")?.params.threadId).toBe(
    "thread-codex-1",
  );
  expect(secondCodex.calls.filter((call) => call.method === "turn/start")).toHaveLength(1);
  expect(emitted.filter((line) => line.type === "system" && line.subtype === "init")).toHaveLength(1);
});
