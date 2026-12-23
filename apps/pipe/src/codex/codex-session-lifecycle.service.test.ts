import { expect, test } from "bun:test";
import { controlLine, createLineStream, parsedRecord } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { AcpSessionMapping, JsonRecord, SdkBridgeOptions } from "../acp/acp.types.ts";
import { parseClaudeArgs } from "../acp/acp-args.policy.ts";
import type { FakeRpc } from "./_codex-fake-rpc.ts";
import { createFakeCodex } from "./_codex-fake-server.ts";
import type { CodexSessionDeps } from "./codex.types.ts";
import type { CodexAnswer, CodexRpc } from "./codex-connection.types.ts";
import { CODEX_MODEL_PREFIX } from "./codex-protocol.policy.ts";
import { runCodexSession } from "./codex-session.service.ts";

/*
 * Lifecycle tests for `seatd-pipe --codex`: the `<pid>.json` record from startup to EOF, a failed start that closes
 * its child and is retried next turn, a visible first turn with prior history, SDK MCP calls released when codex dies, and queued messages' text and origin.
 */

const CLOCK_MS = 1_700_000_000_000;
const EXISTING_TRANSCRIPT = [
  JSON.stringify({ type: "user", uuid: "t-1", message: { role: "user", content: "Earlier question" } }),
  JSON.stringify({
    type: "assistant",
    uuid: "t-2",
    message: { role: "assistant", content: [{ type: "text", text: "Earlier answer" }] },
  }),
].join("\n");

interface CodexWorld {
  readonly deps: CodexSessionDeps;
  readonly emitted: JsonRecord[];
  readonly transcriptLines: string[];
  readonly records: { readonly isBusy: boolean; readonly sessionId: string }[];
  wasRemoved(): boolean;
  forward(serverName: string, message: JsonRecord): Promise<JsonRecord | undefined>;
}

function createCodexWorld(options: {
  readonly argv: readonly string[];
  readonly existingTranscript?: string;
  start(): CodexRpc | undefined;
}): CodexWorld {
  const emitted: JsonRecord[] = [];
  const transcriptLines: string[] = [];
  const records: { readonly isBusy: boolean; readonly sessionId: string }[] = [];
  const mappings = new Map<string, AcpSessionMapping>();
  let bridge: SdkBridgeOptions | undefined;
  let isRemoved = false;
  let seq = 0;
  const deps: CodexSessionDeps = {
    cwd: "/workspace/project",
    prefix: CODEX_MODEL_PREFIX,
    launch: parseClaudeArgs(options.argv),
    now: () => CLOCK_MS,
    uuid: () => {
      seq += 1;
      return `c-${seq}`;
    },
    writeLine: (line: JsonRecord): void => {
      emitted.push(line);
    },
    log: (): void => undefined,
    startCodex: () => Promise.resolve({ connection: options.start(), reason: "codex not installed" }),
    startSdkBridge: (bridgeOptions: SdkBridgeOptions) => {
      bridge = bridgeOptions;
      return Promise.resolve({
        urlPrefix: "http://127.0.0.1:42000/mcp",
        token: "t",
        close: (): void => undefined,
      });
    },
    openTranscript: () => ({
      readExisting: () => Promise.resolve(options.existingTranscript),
      appendLine: (line: string): Promise<void> => {
        transcriptLines.push(line);
        return Promise.resolve();
      },
    }),
    openSessionRecord: () => ({
      write: (input: { readonly isBusy: boolean; readonly sessionId: string }): Promise<void> => {
        records.push(input);
        return Promise.resolve();
      },
      remove: (): Promise<void> => {
        isRemoved = true;
        return Promise.resolve();
      },
    }),
    sessionMap: {
      read: (id: string) => Promise.resolve(mappings.get(id)),
      write: (id: string, mapping: AcpSessionMapping): Promise<void> => {
        mappings.set(id, mapping);
        return Promise.resolve();
      },
    },
  };
  return {
    deps,
    emitted,
    transcriptLines,
    records,
    wasRemoved: (): boolean => isRemoved,
    forward: (serverName: string, message: JsonRecord) =>
      bridge?.forward(serverName, message) ?? Promise.resolve(undefined),
  };
}

function codexServer(onTurn: (input: string, self: FakeRpc) => CodexAnswer | Promise<CodexAnswer>): FakeRpc {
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

function completeTurn(self: FakeRpc, id: string): CodexAnswer {
  self.emit({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id, status: "completed" } } });
  return { kind: "result", result: { turn: { id } } };
}

function resultsOf(world: CodexWorld): readonly JsonRecord[] {
  return world.emitted.filter((line) => line.type === "result");
}

test("writes <pid>.json at startup and removes it at EOF though codex never started", async () => {
  const world = createCodexWorld({ argv: ["--session-id=desktop-c"], start: () => undefined });
  const stdin = createLineStream();
  const running = runCodexSession(world.deps, stdin.iterable);
  await waitUntil(() => world.records.length > 0);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Hello" } });
  await waitUntil(() => resultsOf(world).length === 1);
  stdin.end();
  await running;

  expect(world.records).toEqual([{ isBusy: false, sessionId: "desktop-c" }]);
  expect(resultsOf(world)[0]?.session_id).toBe("desktop-c");
  expect(world.wasRemoved()).toBe(true);
});

test("a failed start closes the child it started, and the next turn starts codex again", async () => {
  const broken = createFakeCodex((method) => {
    if (method === "initialize") {
      return { kind: "refused", code: -32_603, message: "busy" };
    }
    return { kind: "result", result: {} };
  });
  let isBrokenClosed = false;
  const brokenConnection: CodexRpc = {
    ...broken.connection,
    close: (): void => {
      isBrokenClosed = true;
      broken.connection.close();
    },
  };
  const healthy = codexServer((_input, self) => completeTurn(self, "turn-ok"));
  let starts = 0;
  const world = createCodexWorld({
    argv: [],
    start: () => {
      starts += 1;
      if (starts === 1) {
        return brokenConnection;
      }
      return healthy.connection;
    },
  });
  const stdin = createLineStream();
  const running = runCodexSession(world.deps, stdin.iterable);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "First" } });
  await waitUntil(() => resultsOf(world).length === 1);
  stdin.push({ type: "user", uuid: "u-2", message: { role: "user", content: "Second" } });
  await waitUntil(() => resultsOf(world).length === 2);
  stdin.end();
  await running;

  expect(isBrokenClosed).toBe(true);
  expect(starts).toBe(2);
  expect(resultsOf(world).map((line) => line.is_error)).toEqual([true, false]);
});

test("the first Codex turn includes history and the actual request, with no hidden execution", async () => {
  const turns: string[] = [];
  const respawned = codexServer((input, self) => {
    turns.push(input);
    return completeTurn(self, `turn-${turns.length}`);
  });
  let starts = 0;
  const world = createCodexWorld({
    argv: ["--resume=desktop-r", "--model=claude-oai--6.2-sol"],
    existingTranscript: EXISTING_TRANSCRIPT,
    start: () => {
      starts += 1;
      return respawned.connection;
    },
  });
  const stdin = createLineStream();
  const running = runCodexSession(world.deps, stdin.iterable);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Continue please" } });
  await waitUntil(() => resultsOf(world).length === 1);
  stdin.end();
  await running;

  expect(starts).toBe(1);
  expect(turns).toHaveLength(1);
  expect(turns[0]).toContain("Earlier question");
  expect(turns[0]).toContain("Continue please");
  expect(resultsOf(world)[0]?.is_error).toBe(false);
});

test("an SDK MCP call codex was waiting on is answered when codex dies mid-turn", async () => {
  let world: CodexWorld | undefined;
  let isCallSettled = false;
  const codex = codexServer((_input, self) => {
    void world
      ?.forward("ccd_session", { jsonrpc: "2.0", id: 4, method: "tools/call", params: {} })
      .then(() => {
        isCallSettled = true;
      })
      .catch((error: unknown) => {
        reportError(error);
      });
    queueMicrotask(() => self.closeIncoming());
    return { kind: "result", result: { turn: { id: "turn-mcp" } } };
  });
  world = createCodexWorld({ argv: [], start: () => codex.connection });
  const stdin = createLineStream();
  const running = runCodexSession(world.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize", sdkMcpServers: ["ccd_session"] }));
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Use a Desktop tool" } });
  await waitUntil(() => isCallSettled);
  stdin.end();
  await running;

  expect(isCallSettled).toBe(true);
});

test("a message its line says no person wrote is recorded as Claude Code records one", async () => {
  const codex = codexServer((_input, self) => {
    queueMicrotask(() => completeTurn(self, "turn-1"));
    return { kind: "result", result: { turn: { id: "turn-1" } } };
  });
  const world = createCodexWorld({ argv: [], start: () => codex.connection });
  const stdin = createLineStream();
  const running = runCodexSession(world.deps, stdin.iterable);
  stdin.push({
    type: "user",
    uuid: "u-1",
    isSynthetic: true,
    message: { role: "user", content: "The build passed" },
  });
  await waitUntil(() => resultsOf(world).length === 1);
  stdin.end();
  await running;

  const recorded = world.transcriptLines
    .map((line) => parsedRecord(line))
    .find((line) => line?.type === "user");
  expect(recorded).toMatchObject({ uuid: "u-1", origin: { kind: "unclassified" } });
});

test("a message queued mid-turn records its text from content blocks and its origin", async () => {
  const turnDone = Promise.withResolvers<undefined>();
  const codex = codexServer((_input, self) => {
    void turnDone.promise
      .then(() => completeTurn(self, "turn-long"))
      .catch((error: unknown) => {
        reportError(error);
      });
    return { kind: "result", result: { turn: { id: "turn-long" } } };
  });
  const world = createCodexWorld({ argv: [], start: () => codex.connection });
  const stdin = createLineStream();
  const running = runCodexSession(world.deps, stdin.iterable);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Long task" } });
  await waitUntil(() => codex.calls.some((call) => call.method === "turn/start"));
  stdin.push({
    type: "user",
    uuid: "u-2",
    origin: { kind: "peer", from: "builder" },
    message: { role: "user", content: [{ type: "text", text: "Status?" }] },
  });
  await waitUntil(() => world.transcriptLines.some((line) => line.includes("queue-operation")));
  turnDone.resolve(undefined);
  await waitUntil(() => resultsOf(world).length === 2);
  stdin.end();
  await running;

  const enqueue = world.transcriptLines
    .map((line) => parsedRecord(line))
    .find((line) => line?.operation === "enqueue");
  expect(enqueue).toMatchObject({
    commandUuid: "u-2",
    content: "Status?",
    origin: { kind: "peer", from: "builder" },
  });
});
