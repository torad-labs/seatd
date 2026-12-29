import { expect, test } from "bun:test";
import { controlLine, createLineStream, findControlReply } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { AcpMcpServer, AcpSessionMapping, JsonRecord } from "../acp/acp.types.ts";
import { parseClaudeArgs } from "../acp/acp-args.policy.ts";
import type { FakeRpc } from "./_codex-fake-rpc.ts";
import { createFakeCodex } from "./_codex-fake-server.ts";
import type { CodexSessionDeps, CodexStartOptions } from "./codex.types.ts";
import { CODEX_MODEL_PREFIX } from "./codex-protocol.policy.ts";
import { runCodexSession } from "./codex-session.service.ts";

/*
 * Crash-recovery tests for `seatd-pipe --codex`: when `codex app-server` exits unexpectedly between turns, the bridge
 * detaches the dead connection and respawns with preserved MCP servers + `thread/resume` on the next user turn,
 * preserves Desktop MCP servers after a failed first open, names one that is no server, and keeps `set_model` across
 * respawn.
 */

const CLOCK_START = 1_700_000_000_000;
const CLOCK_STEP = 50;
const ERROR_CODE_BUSY = -32_603;

function createResumableFakeCodex(turnId: string): FakeRpc {
  return createFakeCodex((method, _params, self) => {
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
            {
              id: "gpt-6.3-pro",
              model: "gpt-6.3-pro",
              displayName: "GPT-6.3-Pro",
              isDefault: false,
              supportedReasoningEfforts: [{ reasoningEffort: "high" }],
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
  onStart: (start: CodexStartOptions) => FakeRpc | undefined,
  emitted: JsonRecord[],
  options?: { readonly argv?: readonly string[] | undefined },
): CodexSessionDeps {
  const mappings = new Map<string, AcpSessionMapping>();
  let seq = 0;
  let clock = CLOCK_START;
  const deps: CodexSessionDeps = {
    cwd: "/workspace/project",
    prefix: CODEX_MODEL_PREFIX,
    realFolderOf: (path: string): string => path,
    saveAttached: (): string => "/attached/file",
    moveSession: (): void => undefined,
    launch: parseClaudeArgs(
      options?.argv ?? ["--model=claude-oai--6.2-sol", "--session-id=desktop-codex-recover"],
    ),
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
    startCodex: (start: CodexStartOptions) => {
      const server = onStart(start);
      if (server === undefined) {
        return Promise.resolve({ connection: undefined, reason: "temporary spawn failure" });
      }
      return Promise.resolve({ connection: server.connection, reason: "" });
    },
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

test("Desktop and external servers survive failed initialization, a successful retry and a thread resume after exit", async () => {
  const broken = createFakeCodex((method) => {
    if (method === "initialize") {
      return { kind: "refused", code: ERROR_CODE_BUSY, message: "booting" };
    }
    return { kind: "result", result: {} };
  });
  const firstCodex = createResumableFakeCodex("turn-1");
  const secondCodex = createResumableFakeCodex("turn-2");
  const children = [broken, firstCodex, secondCodex];
  const starts: (readonly AcpMcpServer[])[] = [];
  const emitted: JsonRecord[] = [];
  const deps = createRecoveryDeps((start) => {
    starts.push(start.mcpServers);
    return children.shift();
  }, emitted);
  const stdin = createLineStream();
  const running = runCodexSession(deps, stdin.iterable);
  stdin.push(
    controlLine("init-1", {
      subtype: "initialize",
      sdkMcpServers: ["ccd_session"],
      mcpServers: { ext: { command: "/usr/bin/env", args: ["ext-mcp"] } },
    }),
  );
  await waitUntil(() => findControlReply(emitted, "init-1") !== undefined);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Retry turn" } });
  await waitUntil(() => emitted.filter((line) => line.type === "result").length === 1);
  firstCodex.closeIncoming();
  await Promise.resolve();
  await Promise.resolve();

  stdin.push({ type: "user", uuid: "u-2", message: { role: "user", content: "Second turn" } });
  await waitUntil(() => emitted.filter((line) => line.type === "result").length === 2);
  stdin.end();
  await running;

  expect(starts.map((servers) => servers.map((server) => server.name).sort())).toEqual([
    ["ccd_session", "ext"],
    ["ccd_session", "ext"],
    ["ccd_session", "ext"],
  ]);
  expect(emitted.filter((line) => line.type === "result").map((line) => line.is_error)).toEqual([
    false,
    false,
  ]);
  expect(secondCodex.calls.some((call) => call.method === "thread/start")).toBe(false);
  expect(secondCodex.calls.find((call) => call.method === "thread/resume")?.params.threadId).toBe(
    "thread-codex-1",
  );
  expect(secondCodex.calls.filter((call) => call.method === "turn/start")).toHaveLength(1);
  expect(emitted.filter((line) => line.type === "system" && line.subtype === "init")).toHaveLength(1);
});

test("a malformed server of an initialize is logged by name with why, and never with what it holds", async () => {
  const token = "test-token-never-said";
  const emitted: JsonRecord[] = [];
  const logged: string[] = [];
  const deps: CodexSessionDeps = {
    ...createRecoveryDeps(() => createResumableFakeCodex("turn-1"), emitted),
    log: (line: string): void => {
      logged.push(line);
    },
  };
  const stdin = createLineStream();
  const running = runCodexSession(deps, stdin.iterable);
  const mcpServers = { broken: { type: "http", headers: { authorization: token } } };
  stdin.push(controlLine("init-1", { subtype: "initialize", mcpServers }));
  await waitUntil(() => findControlReply(emitted, "init-1") !== undefined);
  stdin.end();
  await running;
  const said = logged.filter((line) => line.includes('"broken"'));
  expect(said).toHaveLength(1);
  expect(said[0]).toContain('"url" must be a non-empty string for type "http"');
  expect(JSON.stringify([logged, emitted])).not.toContain(token);
});

test("currentModel set via set_model survives a crash and respawn without reverting to launch default", async () => {
  const firstCodex = createResumableFakeCodex("turn-1");
  const secondCodex = createResumableFakeCodex("turn-2");
  let starts = 0;
  const emitted: JsonRecord[] = [];
  const deps = createRecoveryDeps(
    () => {
      starts += 1;
      if (starts === 1) {
        return firstCodex;
      }
      return secondCodex;
    },
    emitted,
    { argv: ["--session-id=desktop-model-keep"] },
  );
  const stdin = createLineStream();
  const running = runCodexSession(deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(emitted, "init-1") !== undefined);
  stdin.push(controlLine("model-1", { subtype: "set_model", model: "claude-oai--6.3-pro" }));
  await waitUntil(() => findControlReply(emitted, "model-1") !== undefined);

  firstCodex.closeIncoming();
  await Promise.resolve();
  await Promise.resolve();

  stdin.push({ type: "user", uuid: "u-2", message: { role: "user", content: "After crash" } });
  await waitUntil(() => emitted.filter((line) => line.type === "result").length === 1);
  stdin.end();
  await running;

  expect(starts).toBe(2);
  expect(secondCodex.calls.find((call) => call.method === "thread/resume")?.params.model).toBe("gpt-6.3-pro");
  expect(secondCodex.calls.find((call) => call.method === "turn/start")?.params.model).toBe("gpt-6.3-pro");
  const result = emitted.find((line) => line.type === "result");
  expect(JSON.stringify(result?.modelUsage)).toContain("claude-oai--6.3-pro");
});
