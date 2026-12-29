import { expect, test } from "bun:test";
import { controlLine, createLineStream, findControlReply } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { parseClaudeArgs } from "../acp/acp-args.policy.ts";
import { codexServer, completeTurn } from "./_codex-fake-server.ts";
import { EARLIER_CONVERSATION } from "./_codex-send-now-world.ts";
import { codexDeps } from "./_codex-session-deps.ts";
import type { CodexSessionDeps } from "./codex.types.ts";
import type { CodexRpc } from "./codex-connection.types.ts";
import { runCodexSession } from "./codex-session.service.ts";

/*
 * Resilience tests for Codex turn and action-drain state: unexpected throws in queued controls or user turns never
 * wedge `isTurnRunning`, Desktop UI, or `<pid>.json`; a refused start keeps history, but an accepted interrupted turn consumes it.
 */

const ERROR_CODE_BUSY = -32_000;
const THIRD_ATTEMPT = 3;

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
  start(): CodexRpc | undefined;
}): ResilienceWorld {
  const emitted: JsonRecord[] = [];
  const logs: string[] = [];
  const records: { readonly isBusy: boolean; readonly sessionId: string }[] = [];
  const deps = codexDeps(emitted, {
    launch: parseClaudeArgs(options.argv),
    log: (line: string): void => {
      logs.push(line);
    },
    startCodex: () => Promise.resolve({ connection: options.start(), reason: "unavailable" }),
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
  });
  return { deps, emitted, logs, records };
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
  expect(world.records.map((entry) => entry.isBusy)).toEqual([false, false, true, false, true, false]);
});

test("a crash after accepting a combined turn never auto-replays the user's work", async () => {
  const turns: string[] = [];
  const crashing = codexServer((input, self) => {
    turns.push(input);
    queueMicrotask(() => self.closeIncoming());
    return { kind: "result", result: { turn: { id: "first" } } };
  });
  const next = codexServer((input, self) => {
    turns.push(input);
    return completeTurn(self, "second");
  });
  const servers = [crashing, next];
  const world = createWorld({
    argv: ["--resume=desktop-r"],
    existingTranscript: EARLIER_CONVERSATION,
    start: () => (servers.shift() ?? next).connection,
  });
  const stdin = createLineStream();
  const running = runCodexSession(world.deps, stdin.iterable);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "First attempt" } });
  await waitUntil(() => resultsOf(world).length === 1);
  expect(turns).toHaveLength(1);
  expect(turns[0]).toContain("Prior prompt");
  expect(turns[0]).toContain("First attempt");
  expect(resultsOf(world)[0]?.is_error).toBe(true);
  stdin.push({ type: "user", uuid: "u-2", message: { role: "user", content: "Recovered turn" } });
  await waitUntil(() => resultsOf(world).length === 2);
  stdin.end();
  await running;
  expect(turns).toHaveLength(2);
  expect(turns[1]).toContain("Recovered turn");
  expect(resultsOf(world)[1]?.is_error).toBe(false);
});

test("refused work keeps history for retry, but an accepted interrupted turn consumes it", async () => {
  const turns: string[] = [];
  const codex = codexServer((input, self) => {
    turns.push(input);
    if (turns.length === 1) {
      return { kind: "refused", code: ERROR_CODE_BUSY, message: "rate limited" };
    }
    if (turns.length === 2) {
      return completeTurn(self, "handoff-interrupted", "interrupted");
    }
    return completeTurn(self, `turn-${turns.length}`);
  });
  const world = createWorld({
    argv: ["--resume=desktop-refuse"],
    existingTranscript: EARLIER_CONVERSATION,
    start: () => codex.connection,
  });
  const stdin = createLineStream();
  const running = runCodexSession(world.deps, stdin.iterable);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "First try" } });
  await waitUntil(() => resultsOf(world).length === 1);
  stdin.push({ type: "user", uuid: "u-2", message: { role: "user", content: "Second try" } });
  await waitUntil(() => resultsOf(world).length === 2);
  expect(resultsOf(world)[0]?.result).toBe("rate limited");
  expect(resultsOf(world).map((line) => line.is_error)).toEqual([true, true]);
  expect(turns).toHaveLength(2);
  stdin.push({ type: "user", uuid: "u-3", message: { role: "user", content: "Next turn" } });
  await waitUntil(() => resultsOf(world).length === THIRD_ATTEMPT);
  stdin.end();
  await running;

  expect(turns).toHaveLength(THIRD_ATTEMPT);
  expect(turns[0]).toContain("Prior prompt");
  expect(turns[0]).toContain("First try");
  expect(turns[1]).toContain("Prior prompt");
  expect(turns[1]).toContain("Second try");
  expect(turns[2]).not.toContain("Prior prompt");
  expect(turns[2]).toContain("Next turn");
  expect(resultsOf(world)[2]?.is_error).toBe(false);
});
