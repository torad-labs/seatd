import { expect, test } from "bun:test";
import { controlLine, createLineStream, type FakeAgy } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { AcpAnswer, AcpConnection, JsonRecord, SdkBridgeOptions } from "../acp/acp.types.ts";
import { parseClaudeArgs } from "../acp/acp-args.policy.ts";
import { stringField } from "../acp/acp-json.policy.ts";
import { createFakeCodex } from "./_codex-fake-server.ts";
import type { CodexSessionDeps } from "./codex.types.ts";
import { JSON_RPC_INTERNAL_ERROR } from "./codex-events.service.ts";
import { CODEX_MODEL_PREFIX } from "./codex-protocol.policy.ts";
import { runCodexSession } from "./codex-session.service.ts";

/*
 * Resilience tests for Codex incoming events and controls: `detachDeadCodexSession` always closes the child
 * connection (including on rollout I/O errors during compaction), stale `turn/completed` notifications with a
 * mismatched `turnId` are ignored, `pendingMcp` calls time out instead of wedging Codex, and `turn/interrupt`
 * refusals are logged.
 */

const CLOCK_MS = 1_700_000_000_000;
const FAST_MCP_TIMEOUT_MS = 25;
const INTERRUPT_REFUSED_CODE = -32_001;
const MCP_RPC_ID = 7;

interface EventsWorld {
  readonly deps: CodexSessionDeps;
  readonly emitted: JsonRecord[];
  readonly logs: string[];
  forward(serverName: string, message: JsonRecord): Promise<JsonRecord | undefined>;
}

function createEventsWorld(options: {
  readonly mcpTimeoutMs?: number | undefined;
  readonly readRolloutTail?: ((path: string) => Promise<string | undefined>) | undefined;
  start(): AcpConnection | undefined;
}): EventsWorld {
  const emitted: JsonRecord[] = [];
  const logs: string[] = [];
  let bridge: SdkBridgeOptions | undefined;
  let seq = 0;
  const deps: CodexSessionDeps = {
    cwd: "/workspace/project",
    prefix: CODEX_MODEL_PREFIX,
    launch: parseClaudeArgs([]),
    now: () => CLOCK_MS,
    uuid: () => {
      seq += 1;
      return `e-${seq}`;
    },
    writeLine: (line: JsonRecord): void => {
      emitted.push(line);
    },
    log: (line: string): void => {
      logs.push(line);
    },
    startCodex: () => Promise.resolve({ connection: options.start(), reason: "unavailable" }),
    startSdkBridge: (bridgeOptions: SdkBridgeOptions) => {
      bridge = bridgeOptions;
      return Promise.resolve({
        urlPrefix: "http://127.0.0.1:42000/mcp",
        token: "tok",
        close: (): void => undefined,
      });
    },
    openTranscript: () => ({
      readExisting: () => Promise.resolve(undefined),
      appendLine: () => Promise.resolve(),
    }),
    openSessionRecord: () => ({ write: () => Promise.resolve(), remove: () => Promise.resolve() }),
    ...(options.readRolloutTail !== undefined && { readRolloutTail: options.readRolloutTail }),
    mcpTimeoutMs: options.mcpTimeoutMs,
  };
  return {
    deps,
    emitted,
    logs,
    forward: (serverName: string, message: JsonRecord) =>
      bridge?.forward(serverName, message) ?? Promise.resolve(undefined),
  };
}

function trackClose(codex: FakeAgy): { readonly connection: AcpConnection; closeCount(): number } {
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
  const connections: AcpConnection[] = [trackedFirst.connection, secondCodex.connection];
  let starts = 0;
  const world = createEventsWorld({
    readRolloutTail: (): Promise<string | undefined> => Promise.reject(new Error("EIO rollout read")),
    start: () => {
      starts += 1;
      return connections.shift();
    },
  });
  const stdin = createLineStream();
  const running = runCodexSession(world.deps, stdin.iterable);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Compact me" } });
  await waitUntil(() => firstCodex.calls.some((call) => call.method === "turn/start"));
  firstCodex.emit({
    jsonrpc: "2.0",
    method: "item/completed",
    params: { turnId: "turn-1", item: { id: "cmp-1", type: "contextCompaction" } },
  });
  await waitUntil(() => world.emitted.filter((line) => line.type === "result").length === 1);
  expect(trackedFirst.closeCount()).toBeGreaterThanOrEqual(1);
  expect(world.logs.some((line) => line.includes("EIO rollout read"))).toBe(true);

  stdin.push({ type: "user", uuid: "u-2", message: { role: "user", content: "Next turn" } });
  await waitUntil(() => world.emitted.filter((line) => line.type === "result").length === 2);
  stdin.end();
  await running;
  expect(starts).toBe(2);
  expect(world.emitted.filter((line) => line.type === "result")[1]?.is_error).toBe(false);
});

test("ignores stale turn/completed events whose turnId does not match the active turn", async () => {
  const codex = createFakeCodex((method) => {
    if (method === "thread/start") {
      return { kind: "result", result: { thread: { id: "thread-1" } } };
    }
    if (method === "turn/start") {
      return { kind: "result", result: { turn: { id: "turn-current" } } };
    }
    return { kind: "result", result: {} };
  });
  const world = createEventsWorld({ start: () => codex.connection });
  const stdin = createLineStream();
  const running = runCodexSession(world.deps, stdin.iterable);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Run" } });
  await waitUntil(() => codex.calls.some((call) => call.method === "turn/start"));
  await Promise.resolve();
  await Promise.resolve();

  codex.emit({
    jsonrpc: "2.0",
    method: "turn/completed",
    params: { turn: { id: "turn-stale", status: "interrupted" } },
  });
  await Promise.resolve();
  await Promise.resolve();
  expect(world.emitted.filter((line) => line.type === "result")).toHaveLength(0);

  codex.emit({
    jsonrpc: "2.0",
    method: "turn/completed",
    params: { turn: { id: "turn-current", status: "completed" } },
  });
  await waitUntil(() => world.emitted.filter((line) => line.type === "result").length === 1);
  stdin.end();
  await running;

  const finalResult = world.emitted.find((line) => line.type === "result");
  expect(finalResult?.is_error).toBe(false);
  expect(finalResult?.stop_reason).toBe("end_turn");
});

test("pendingMcp calls time out with a JSON-RPC error instead of hanging Codex forever", async () => {
  const codex = createFakeCodex((method) => {
    if (method === "thread/start") {
      return { kind: "result", result: { thread: { id: "thread-1" } } };
    }
    return { kind: "result", result: {} };
  });
  const world = createEventsWorld({
    mcpTimeoutMs: FAST_MCP_TIMEOUT_MS,
    start: () => codex.connection,
  });
  const stdin = createLineStream();
  const running = runCodexSession(world.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize", sdkMcpServers: ["ccd_session"] }));
  await waitUntil(() => world.emitted.some((line) => line.type === "control_response"));

  const reply = await world.forward("ccd_session", {
    jsonrpc: "2.0",
    id: MCP_RPC_ID,
    method: "tools/call",
    params: {},
  });
  stdin.end();
  await running;

  expect(reply).toMatchObject({
    jsonrpc: "2.0",
    id: MCP_RPC_ID,
    error: { code: JSON_RPC_INTERNAL_ERROR },
  });
  expect(world.logs.some((line) => line.includes("ccd_session") && line.includes("timed out"))).toBe(true);
});

test("logs turn/interrupt refusals cleanly instead of ignoring them", async () => {
  const codex = createFakeCodex((method): AcpAnswer => {
    if (method === "thread/start") {
      return { kind: "result", result: { thread: { id: "thread-1" } } };
    }
    if (method === "turn/start") {
      return { kind: "result", result: { turn: { id: "turn-active" } } };
    }
    if (method === "turn/interrupt") {
      return { kind: "refused", code: INTERRUPT_REFUSED_CODE, message: "turn already finishing" };
    }
    return { kind: "result", result: {} };
  });
  const world = createEventsWorld({ start: () => codex.connection });
  const stdin = createLineStream();
  const running = runCodexSession(world.deps, stdin.iterable);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Long run" } });
  await waitUntil(() => codex.calls.some((call) => call.method === "turn/start"));
  await Promise.resolve();
  await Promise.resolve();

  stdin.push(controlLine("int-1", { subtype: "interrupt" }));
  await waitUntil(() =>
    world.logs.some(
      (line) =>
        line.includes("turn/interrupt") &&
        line.includes(String(INTERRUPT_REFUSED_CODE)) &&
        line.includes("turn already finishing"),
    ),
  );
  codex.emit({
    jsonrpc: "2.0",
    method: "turn/completed",
    params: { turn: { id: "turn-active", status: "completed" } },
  });
  await waitUntil(() => world.emitted.some((line) => stringField(line, "type") === "result"));
  stdin.end();
  await running;

  expect(world.logs.some((line) => line.includes("turn already finishing"))).toBe(true);
});
