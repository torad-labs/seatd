import { expect, test } from "bun:test";
import { controlLine, createLineStream, type FakeAgy, findControlReply } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { AcpAnswer, AcpConnection, JsonRecord } from "../acp/acp.types.ts";
import { parseClaudeArgs } from "../acp/acp-args.policy.ts";
import { createFakeCodex } from "./_codex-fake-server.ts";
import type { CodexSessionDeps } from "./codex.types.ts";
import { CODEX_MODEL_PREFIX } from "./codex-protocol.policy.ts";
import { runCodexSession } from "./codex-session.service.ts";

/*
 * Resilience tests for Codex turn and action-drain state: unexpected throws in queued controls or user turns never
 * wedge `isTurnRunning`, Desktop UI, or `<pid>.json`; a failed handoff retry never runs the user turn on a dead
 * thread; and refused or interrupted silent handoffs preserve `pendingHandoff` for the next turn.
 */

const CLOCK_MS = 1_700_000_000_000;
const ERROR_CODE_BUSY = -32_000;
const EXPECTED_RETRY_AND_USER_TURNS = 3;
const EXISTING_TRANSCRIPT = [
  JSON.stringify({ type: "user", uuid: "t-1", message: { role: "user", content: "Prior prompt" } }),
  JSON.stringify({
    type: "assistant",
    uuid: "t-2",
    message: { role: "assistant", content: [{ type: "text", text: "Prior reply" }] },
  }),
].join("\n");

interface ResilienceWorld {
  readonly deps: CodexSessionDeps;
  readonly emitted: JsonRecord[];
  readonly logs: string[];
  readonly records: { readonly isBusy: boolean; readonly sessionId: string }[];
}

function createWorld(options: {
  readonly argv: readonly string[];
  readonly existingTranscript?: string | undefined;
  readonly shouldFailAppend?: boolean | undefined;
  start(): AcpConnection | undefined;
}): ResilienceWorld {
  const emitted: JsonRecord[] = [];
  const logs: string[] = [];
  const records: { readonly isBusy: boolean; readonly sessionId: string }[] = [];
  let seq = 0;
  const deps: CodexSessionDeps = {
    cwd: "/workspace/project",
    prefix: CODEX_MODEL_PREFIX,
    launch: parseClaudeArgs(options.argv),
    now: () => CLOCK_MS,
    uuid: () => {
      seq += 1;
      return `r-${seq}`;
    },
    writeLine: (line: JsonRecord): void => {
      emitted.push(line);
    },
    log: (line: string): void => {
      logs.push(line);
    },
    startCodex: () => Promise.resolve({ connection: options.start(), reason: "unavailable" }),
    startSdkBridge: () =>
      Promise.resolve({
        urlPrefix: "http://127.0.0.1:42000/mcp",
        token: "t",
        close: (): void => undefined,
      }),
    openTranscript: () => ({
      readExisting: () => Promise.resolve(options.existingTranscript),
      appendLine: (): Promise<void> => {
        if (options.shouldFailAppend === true) {
          return Promise.reject(new Error("disk full"));
        }
        return Promise.resolve();
      },
    }),
    openSessionRecord: () => ({
      write: (input: { readonly isBusy: boolean; readonly sessionId: string }): Promise<void> => {
        records.push(input);
        return Promise.resolve();
      },
      remove: () => Promise.resolve(),
    }),
  };
  return { deps, emitted, logs, records };
}

function codexServer(onTurn: (input: string, self: FakeAgy) => AcpAnswer | Promise<AcpAnswer>): FakeAgy {
  return createFakeCodex((method, params, self) => {
    if (method === "thread/start" || method === "thread/resume") {
      return { kind: "result", result: { thread: { id: "thread-1" } } };
    }
    if (method === "turn/start") {
      return onTurn(JSON.stringify(params.input), self);
    }
    return { kind: "result", result: {} };
  });
}

function completeTurn(self: FakeAgy, id: string, status = "completed"): AcpAnswer {
  self.emit({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id, status } } });
  return { kind: "result", result: { turn: { id } } };
}

function resultsOf(world: ResilienceWorld): readonly JsonRecord[] {
  return world.emitted.filter((line) => line.type === "result");
}

test("an unexpected throw in a queued control emits controlError, logs, and keeps draining", async () => {
  const codex = codexServer((_input, self) => completeTurn(self, "turn-1"));
  const world = createWorld({ argv: [], shouldFailAppend: true, start: () => codex.connection });
  const stdin = createLineStream();
  const running = runCodexSession(world.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push(controlLine("ren-1", { subtype: "rename_session", title: "New Title" }));
  stdin.push(controlLine("mcp-1", { subtype: "mcp_status" }));
  await waitUntil(() => findControlReply(world.emitted, "mcp-1") !== undefined);
  stdin.end();
  await running;

  expect(findControlReply(world.emitted, "ren-1")).toMatchObject({
    type: "control_response",
    response: { subtype: "error", error: "disk full" },
  });
  expect(findControlReply(world.emitted, "mcp-1")).toMatchObject({
    type: "control_response",
    response: { subtype: "success" },
  });
  expect(world.logs.some((line) => line.includes("disk full"))).toBe(true);
  expect(world.records.at(-1)?.isBusy).toBe(false);
});

test("an unexpected throw during a user turn resets turn state and sessionRecord to idle for the next turn", async () => {
  let turnCalls = 0;
  const codex = codexServer((_input, self) => {
    turnCalls += 1;
    if (turnCalls === 1) {
      return Promise.reject(new Error("unexpected rpc crash"));
    }
    return completeTurn(self, "turn-2");
  });
  const world = createWorld({ argv: [], start: () => codex.connection });
  const stdin = createLineStream();
  const running = runCodexSession(world.deps, stdin.iterable);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "First" } });
  await waitUntil(() => resultsOf(world).length === 1);
  stdin.push({ type: "user", uuid: "u-2", message: { role: "user", content: "Second" } });
  await waitUntil(() => resultsOf(world).length === 2);
  stdin.end();
  await running;

  expect(resultsOf(world)[0]?.is_error).toBe(true);
  expect(resultsOf(world)[0]?.result).toBe("unexpected rpc crash");
  expect(resultsOf(world)[1]?.is_error).toBe(false);
  expect(world.logs.some((line) => line.includes("unexpected rpc crash"))).toBe(true);
  expect(world.records.map((entry) => entry.isBusy)).toEqual([false, false, true, false, false, true, false]);
});

test("when both initial handoff and respawn handoff retry die, never runs user turn on a dead thread", async () => {
  const firstTurns: string[] = [];
  const secondTurns: string[] = [];
  const thirdTurns: string[] = [];
  const crashingFirst = codexServer((input, self) => {
    firstTurns.push(input);
    queueMicrotask(() => self.closeIncoming());
    return { kind: "result", result: { turn: { id: "h-1" } } };
  });
  const crashingSecond = codexServer((input, self) => {
    secondTurns.push(input);
    queueMicrotask(() => self.closeIncoming());
    return { kind: "result", result: { turn: { id: "h-2" } } };
  });
  const healthyThird = codexServer((input, self) => {
    thirdTurns.push(input);
    return completeTurn(self, `ok-${thirdTurns.length}`);
  });
  let starts = 0;
  const world = createWorld({
    argv: ["--resume=desktop-r"],
    existingTranscript: EXISTING_TRANSCRIPT,
    start: () => {
      starts += 1;
      if (starts === 1) {
        return crashingFirst.connection;
      }
      if (starts === 2) {
        return crashingSecond.connection;
      }
      return healthyThird.connection;
    },
  });
  const stdin = createLineStream();
  const running = runCodexSession(world.deps, stdin.iterable);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "First attempt" } });
  await waitUntil(() => resultsOf(world).length === 1);
  stdin.push({ type: "user", uuid: "u-2", message: { role: "user", content: "Recovered turn" } });
  await waitUntil(() => resultsOf(world).length === 2);
  stdin.end();
  await running;

  expect(firstTurns).toHaveLength(1);
  expect(secondTurns).toHaveLength(1);
  expect(secondTurns[0]).not.toContain("First attempt");
  expect(resultsOf(world)[0]?.is_error).toBe(true);
  expect(thirdTurns).toHaveLength(2);
  expect(thirdTurns[0]).toContain("Prior prompt");
  expect(thirdTurns[1]).toContain("Recovered turn");
  expect(resultsOf(world)[1]?.is_error).toBe(false);
});

test("preserves pendingHandoff when the silent handoff turn is refused", async () => {
  const turns: string[] = [];
  const codex = codexServer((input, self) => {
    turns.push(input);
    if (turns.length === 1) {
      return { kind: "refused", code: ERROR_CODE_BUSY, message: "rate limited" };
    }
    return completeTurn(self, `turn-${turns.length}`);
  });
  const world = createWorld({
    argv: ["--resume=desktop-refuse"],
    existingTranscript: EXISTING_TRANSCRIPT,
    start: () => codex.connection,
  });
  const stdin = createLineStream();
  const running = runCodexSession(world.deps, stdin.iterable);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "First try" } });
  await waitUntil(() => resultsOf(world).length === 1);
  stdin.push({ type: "user", uuid: "u-2", message: { role: "user", content: "Second try" } });
  await waitUntil(() => resultsOf(world).length === 2);
  stdin.end();
  await running;

  expect(resultsOf(world)[0]?.is_error).toBe(true);
  expect(resultsOf(world)[0]?.result).toBe("rate limited");
  expect(turns).toHaveLength(EXPECTED_RETRY_AND_USER_TURNS);
  expect(turns[0]).toContain("Prior prompt");
  expect(turns[1]).toContain("Prior prompt");
  expect(turns[2]).toContain("Second try");
  expect(resultsOf(world)[1]?.is_error).toBe(false);
});

test("preserves pendingHandoff when the silent handoff turn is interrupted", async () => {
  const turns: string[] = [];
  const codex = codexServer((input, self) => {
    turns.push(input);
    if (turns.length === 1) {
      return completeTurn(self, "handoff-interrupted", "interrupted");
    }
    return completeTurn(self, `turn-${turns.length}`);
  });
  const world = createWorld({
    argv: ["--resume=desktop-int"],
    existingTranscript: EXISTING_TRANSCRIPT,
    start: () => codex.connection,
  });
  const stdin = createLineStream();
  const running = runCodexSession(world.deps, stdin.iterable);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Interrupted turn" } });
  await waitUntil(() => resultsOf(world).length === 1);
  stdin.push({ type: "user", uuid: "u-2", message: { role: "user", content: "Next turn" } });
  await waitUntil(() => resultsOf(world).length === 2);
  stdin.end();
  await running;

  expect(resultsOf(world)[0]?.is_error).toBe(true);
  expect(turns).toHaveLength(EXPECTED_RETRY_AND_USER_TURNS);
  expect(turns[0]).toContain("Prior prompt");
  expect(turns[1]).toContain("Prior prompt");
  expect(turns[2]).toContain("Next turn");
  expect(resultsOf(world)[1]?.is_error).toBe(false);
});
