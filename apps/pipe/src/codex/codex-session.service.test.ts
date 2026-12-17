import { expect, test } from "bun:test";
import manifest from "../../package.json" with { type: "json" };
import { controlLine, createLineStream, type FakeAgy, findControlReply } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { AcpMcpServer, AcpSessionMapping, JsonRecord } from "../acp/acp.types.ts";
import { parseClaudeArgs } from "../acp/acp-args.policy.ts";
import { recordField, stringField, wireObject } from "../acp/acp-json.policy.ts";
import { createFakeCodex } from "./_codex-fake-server.ts";
import type { CodexSessionDeps, CodexStartOptions } from "./codex.types.ts";
import { codexMcpLaunchOf } from "./codex-mcp.policy.ts";
import { CODEX_MODEL_PREFIX, desktopCodexModelOf, upstreamCodexModelOf } from "./codex-protocol.policy.ts";
import { runCodexSession } from "./codex-session.service.ts";

/*
 * Behavior tests for `seatd-pipe --codex`: MCP CLI override encoding, model-name mapping, `initialize` with
 * `sdkMcpServers` + `appendSystemPrompt` -> `developerInstructions`, streaming text/reasoning/tools/usage,
 * `get_context_usage`, and warm thread mapping persistence.
 */

// Codex counts the cached tokens inside its input tokens: 4000 fresh + 6000 cached.
const SAMPLE_INPUT_TOKENS = 10_000;
const SAMPLE_CACHED_TOKENS = 6000;
const SAMPLE_OUTPUT_TOKENS = 500;
const SAMPLE_WINDOW = 200_000;
const EXPECTED_TOTAL_TOKENS = 10_500;
const CLOCK_START = 1_700_000_000_000;
const CLOCK_STEP = 50;

function createCodexHarness(options: {
  readonly argv: readonly string[];
  readonly codex: FakeAgy;
  readonly startedMcp: AcpMcpServer[];
}): {
  readonly deps: CodexSessionDeps;
  readonly emitted: JsonRecord[];
  readonly mappings: Map<string, AcpSessionMapping>;
} {
  const emitted: JsonRecord[] = [];
  const mappings = new Map<string, AcpSessionMapping>();
  let seq = 0;
  let clock = CLOCK_START;
  const deps: CodexSessionDeps = {
    cwd: "/workspace/project",
    prefix: CODEX_MODEL_PREFIX,
    launch: parseClaudeArgs(options.argv),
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
      options.startedMcp.push(...start.mcpServers);
      return Promise.resolve({ connection: options.codex.connection, reason: "" });
    },
    startSdkBridge: () =>
      Promise.resolve({
        urlPrefix: "http://127.0.0.1:42000/mcp",
        token: "bridge-tok",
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
  return { deps, emitted, mappings };
}

function createFakeCodexServer(): FakeAgy {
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
              supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }],
            },
          ],
        },
      };
    }
    if (method === "thread/start") {
      return { kind: "result", result: { thread: { id: "thread-codex-1" } } };
    }
    if (method === "turn/start") {
      const notify = (name: string, params: JsonRecord): void =>
        self.emit({ jsonrpc: "2.0", method: name, params });
      notify("item/reasoning/summaryTextDelta", { delta: "Inspecting" });
      notify("item/started", { item: { id: "cmd-1", type: "commandExecution", command: "git status" } });
      notify("item/completed", {
        item: { id: "cmd-1", type: "commandExecution", status: "completed", aggregatedOutput: "clean" },
      });
      notify("item/agentMessage/delta", { delta: "All clean." });
      notify("thread/tokenUsage/updated", {
        tokenUsage: {
          modelContextWindow: SAMPLE_WINDOW,
          last: {
            inputTokens: SAMPLE_INPUT_TOKENS,
            cachedInputTokens: SAMPLE_CACHED_TOKENS,
            cacheWriteInputTokens: 0,
            outputTokens: SAMPLE_OUTPUT_TOKENS,
          },
        },
      });
      notify("turn/completed", { turn: { id: "turn-1", status: "completed" } });
      return { kind: "result", result: { turn: { id: "turn-1" } } };
    }
    return { kind: "result", result: {} };
  });
}

test("maps Codex model identifiers to and from Desktop's claude-oai-- prefix", () => {
  const roster = {
    models: [{ id: "gpt-6.2-sol", label: "GPT-6.2-Sol", efforts: ["high"], defaultEffort: "medium" }],
    contextWindow: SAMPLE_WINDOW,
    current: "gpt-6.2-sol",
  };
  expect(desktopCodexModelOf("gpt-6.2-sol")).toBe("claude-oai--6.2-sol");
  expect(upstreamCodexModelOf("claude-oai--6.2-sol[1m]", roster)).toBe("gpt-6.2-sol");
});

test("encodes external + bridged SDK MCP servers into -c TOML overrides without leaking or colliding env", () => {
  const hdrVar = "CODEX_MCP_HDR_0";
  const keyVar = "MCP_KEY";
  const launch = codexMcpLaunchOf([
    {
      name: "ccd",
      type: "http",
      url: "http://127.0.0.1:42000/mcp/ccd",
      headers: [{ name: "x-bridge", value: "tok-val" }],
    },
    {
      name: "stdio",
      command: "/usr/bin/env",
      args: ["mcp-tool"],
      env: [
        { name: keyVar, value: "key-val" },
        { name: "PATH", value: "/bin" },
        { name: "TZ", value: "UTC" },
        { name: "LD_PRELOAD", value: "/evil.so" },
        { name: "DUP", value: "one" },
      ],
    },
    {
      name: "two",
      command: "/usr/bin/env",
      args: [],
      env: [{ name: "DUP", value: "two" }],
    },
  ]);
  const joined = launch.args.join(" ");
  expect(joined).toContain('mcp_servers.ccd.url="http://127.0.0.1:42000/mcp/ccd"');
  expect(joined).toContain(`mcp_servers.ccd.env_http_headers={x-bridge="${hdrVar}"}`);
  expect(joined).toContain('mcp_servers.stdio.command="/bin/sh"');
  expect(joined).toContain('mcp_servers.two.command="/bin/sh"');
  expect(joined).not.toContain("tok-val");
  expect(joined).not.toContain("key-val");
  expect(joined).not.toContain('"/bin"');
  expect(joined).not.toContain("UTC");
  expect(joined).not.toContain('"one"');
  expect(joined).not.toContain('"two"');
  expect(joined).not.toContain("LD_PRELOAD");
  expect(launch.env).toEqual(
    Object.fromEntries([
      [hdrVar, "tok-val"],
      ["CODEX_MCP_ENV_0", "key-val"],
      ["CODEX_MCP_ENV_1", "/bin"],
      ["CODEX_MCP_ENV_2", "UTC"],
      ["CODEX_MCP_ENV_3", "one"],
      ["CODEX_MCP_ENV_4", "two"],
    ]),
  );
  expect(launch.env.TZ).toBeUndefined();
  expect(launch.env.PATH).toBeUndefined();
});

test("runs a full Desktop stream-json turn over codex app-server with MCP bridge, tools, usage, and session map", async () => {
  const startedMcp: AcpMcpServer[] = [];
  const codex = createFakeCodexServer();
  const harness = createCodexHarness({
    argv: ["--model=claude-oai--6.2-sol", "--session-id=desktop-codex-1"],
    codex,
    startedMcp,
  });
  const stdin = createLineStream();
  const running = runCodexSession(harness.deps, stdin.iterable);
  stdin.push(
    controlLine("init-1", {
      subtype: "initialize",
      sdkMcpServers: ["ccd_session"],
      appendSystemPrompt: "Be direct.",
    }),
  );
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Check git" } });
  stdin.push(controlLine("ctx-1", { subtype: "get_context_usage" }));
  await waitUntil(() => findControlReply(harness.emitted, "ctx-1") !== undefined);
  stdin.end();
  await running;

  expect(startedMcp).toHaveLength(1);
  expect(startedMcp[0]?.name).toBe("ccd_session");
  const developerInstructions = stringField(
    codex.calls.find((call) => call.method === "thread/start")?.params,
    "developerInstructions",
  );
  expect(developerInstructions).toContain("Be direct.");
  expect(developerInstructions).toContain("ccd_session");
  expect(codex.calls.find((call) => call.method === "turn/start")?.params.model).toBe("gpt-6.2-sol");
  expect(
    harness.emitted.some(
      (line) =>
        stringField(line, "type") === "system" &&
        stringField(line, "subtype") === "task_started" &&
        stringField(line, "task_id") === "cmd-1",
    ),
  ).toBe(true);
  const ctxBody = recordField(
    recordField(findControlReply(harness.emitted, "ctx-1"), "response"),
    "response",
  );
  expect(ctxBody?.totalTokens).toBe(EXPECTED_TOTAL_TOKENS);
  expect(ctxBody?.rawMaxTokens).toBe(SAMPLE_WINDOW);
  expect(JSON.stringify(findControlReply(harness.emitted, "init-1"))).toContain(
    '"value":"claude-oai--6.2-sol"',
  );
  expect(harness.mappings.get("desktop-codex-1")?.agySessionId).toBe("thread-codex-1");
});

test("codex app-server's initialize is told the bridge's name and package version", async () => {
  const codex = createFakeCodexServer();
  const harness = createCodexHarness({ argv: ["--model=claude-oai--6.2-sol"], codex, startedMcp: [] });
  const stdin = createLineStream();
  const running = runCodexSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Check git" } });
  stdin.end();
  await running;

  const hello = codex.calls.find((call) => call.method === "initialize");
  expect(recordField(hello?.params, "clientInfo")).toEqual({
    name: "seatd-pipe",
    title: "seatd-pipe",
    version: manifest.version,
  });
});

test("answers get_binary_version and get_usage immediately for Desktop launcher verification", async () => {
  const codex = createFakeCodexServer();
  const harness = createCodexHarness({
    argv: [
      "--stands-in-for=/home/user/.config/Claude/claude-code/2.1.330/abc/claude",
      "--model=claude-oai--6.2-sol",
    ],
    codex,
    startedMcp: [],
  });
  const stdin = createLineStream();
  const running = runCodexSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("ver-1", { subtype: "get_binary_version" }));
  stdin.push(controlLine("usage-1", { subtype: "get_usage", skipBehaviors: true }));
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "ver-1")).toMatchObject({
    type: "control_response",
    response: { subtype: "success", response: { version: "2.1.330" } },
  });
  expect(findControlReply(harness.emitted, "usage-1")).toMatchObject({
    type: "control_response",
    response: { subtype: "success", response: { session: wireObject([["model_usage", {}]]) } },
  });
});
