import { controlLine, createLineStream, findControlReply, type LineStream } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord, JsonValue } from "../acp/acp.types.ts";
import { parseClaudeArgs } from "../acp/acp-args.policy.ts";
import { stringField, wireObject } from "../acp/acp-json.policy.ts";
import type { FakeRpc } from "./_codex-fake-rpc.ts";
import { createFakeCodex } from "./_codex-fake-server.ts";
import type { CodexSessionDeps } from "./codex.types.ts";
import { CODEX_MODEL_PREFIX } from "./codex-protocol.policy.ts";
import { runCodexSession } from "./codex-session.service.ts";

/*
 * A Codex session whose edges a Send now test can hold: starting Codex, the session record and a rename each wait on
 * the test when it asks, and Codex's app-server is a fake whose turns run until `turn/interrupt` stops them or the test
 * ends them. `given` is what Codex was given and served, in order: each message by its uuid, and
 * each rename.
 */

const RENAME = "rename";
const MESSAGE_UUID = /u-\d+/gu;

/** A conversation another model ran, so the session hands it to Codex in the first user turn. */
const EARLIER_CONVERSATION = [
  JSON.stringify({ type: "user", uuid: "t-1", message: { role: "user", content: "Prior prompt" } }),
  JSON.stringify({
    type: "assistant",
    uuid: "t-2",
    message: { role: "assistant", content: [{ type: "text", text: "Prior reply" }] },
  }),
].join("\n");

/** A point the session waits at until the test opens it. */
interface Gate {
  isReached(): boolean;
  wait(): Promise<void>;
  open(): void;
}

function gate(): Gate {
  const opened = Promise.withResolvers<void>();
  let isReached = false;
  return {
    isReached: (): boolean => isReached,
    wait: (): Promise<void> => {
      isReached = true;
      return opened.promise;
    },
    open: (): void => opened.resolve(),
  };
}

/** Where the session's edges can be held. */
interface Edges {
  readonly argv: readonly string[];
  readonly existingTranscript: string | undefined;
  startCodex(call: number, codex: FakeRpc): Promise<FakeRpc | undefined>;
  writeRecord(isBusy: boolean): Promise<void>;
  rename(): Promise<void>;
  /** Codex answers its `turn`-th `turn/start` (from 1) once this settles. */
  answerTurnStart(turn: number): Promise<void>;
}

interface World {
  /** The Codex started last. */
  codex: FakeRpc;
  readonly emitted: JsonRecord[];
  readonly stdin: LineStream;
  readonly running: Promise<void>;
  readonly given: string[];
  readonly ended: Set<string>;
}

const DEFAULT_EDGES: Edges = {
  argv: ["--model=claude-oai--6.2-sol", "--session-id=desktop-send-now"],
  existingTranscript: undefined,
  startCodex: (_call: number, codex: FakeRpc): Promise<FakeRpc | undefined> => Promise.resolve(codex),
  writeRecord: (): Promise<void> => Promise.resolve(),
  rename: (): Promise<void> => Promise.resolve(),
  answerTurnStart: (): Promise<void> => Promise.resolve(),
};

/** What a turn was given: its message, the last one named in its input (a message stopped before it comes first). */
function givenOf(input: string): string {
  const uuid = input.match(MESSAGE_UUID)?.at(-1);
  return uuid ?? input;
}

function completion(turnId: string, status: string): JsonRecord {
  return { jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: turnId, status } } };
}

/** Codex's app-server: each turn runs until `turn/interrupt` stops it or the test ends it. */
function fakeCodex(given: string[], ended: Set<string>, edges: Edges): FakeRpc {
  let turns = 0;
  return createFakeCodex(async (method, params, self) => {
    if (method === "initialize") {
      return { kind: "result", result: { userAgent: "codex/0.170.0" } };
    }
    if (method === "thread/start" || method === "thread/resume") {
      return { kind: "result", result: { thread: { id: "thread-1" } } };
    }
    if (method === "turn/start") {
      turns += 1;
      const turn = turns;
      given.push(givenOf(JSON.stringify(params.input)));
      await edges.answerTurnStart(turn);
      return { kind: "result", result: { turn: { id: `turn-${turn}` } } };
    }
    if (method === "turn/interrupt") {
      const turnId = stringField(params, "turnId") ?? "";
      ended.add(turnId);
      self.emit(completion(turnId, "interrupted"));
    }
    return { kind: "result", result: {} };
  });
}

function sessionDeps(edges: Edges, world: Omit<World, "running" | "stdin">): CodexSessionDeps {
  let seq = 0;
  let starts = 0;
  return {
    cwd: "/workspace/project",
    prefix: CODEX_MODEL_PREFIX,
    realFolderOf: (path: string): string => path,
    saveAttached: (): string => "/attached/file",
    moveSession: (): void => undefined,
    launch: parseClaudeArgs(edges.argv),
    now: () => Date.now(),
    uuid: (): string => {
      seq += 1;
      return `c-${seq}`;
    },
    writeLine: (line: JsonRecord): void => {
      world.emitted.push(line);
    },
    log: (): void => undefined,
    startCodex: async (): ReturnType<CodexSessionDeps["startCodex"]> => {
      starts += 1;
      if (starts > 1) {
        // One that was ended is not started again.
        world.codex = fakeCodex(world.given, world.ended, edges);
      }
      const started = await edges.startCodex(starts, world.codex);
      return { connection: started?.connection, reason: "codex is not installed" };
    },
    startSdkBridge: () =>
      Promise.resolve({ urlPrefix: "http://127.0.0.1:1/mcp", token: "t", close: (): void => undefined }),
    openTranscript: () => ({
      readExisting: () => Promise.resolve(edges.existingTranscript),
      appendLine: (): Promise<void> => Promise.resolve(),
    }),
    openSessionRecord: () => ({
      write: (input: { readonly isBusy: boolean }): Promise<void> => edges.writeRecord(input.isBusy),
      rename: (): Promise<void> => {
        world.given.push(RENAME);
        return edges.rename();
      },
      remove: () => Promise.resolve(),
    }),
  };
}

function openWorld(edges: Edges): World {
  const given: string[] = [];
  const ended = new Set<string>();
  const parts: Omit<World, "running" | "stdin"> = {
    codex: fakeCodex(given, ended, edges),
    emitted: [],
    given,
    ended,
  };
  const stdin = createLineStream();
  const running = runCodexSession(sessionDeps(edges, parts), stdin.iterable);
  return Object.assign(parts, { stdin, running });
}

function endTurn(world: World, turnId: string): void {
  if (world.ended.has(turnId)) {
    return;
  }
  world.ended.add(turnId);
  world.codex.emit(completion(turnId, "completed"));
}

function userLine(uuid: string): JsonRecord {
  return { type: "user", uuid, message: { role: "user", content: `message ${uuid}` } };
}

function renameLine(requestId: string): JsonRecord {
  return controlLine(requestId, { subtype: "rename_session", title: `Title ${requestId}` });
}

function sendNowLine(requestId: string, uuid: string): JsonRecord {
  return controlLine(
    requestId,
    wireObject([
      ["subtype", "update_queued_message"],
      ["message_uuid", uuid],
      ["priority", "now"],
    ]),
  );
}

function interruptedTurns(world: World): readonly (string | undefined)[] {
  return world.codex.calls
    .filter((call) => call.method === "turn/interrupt")
    .map((call) => stringField(call.params, "turnId"));
}

/** The input of each turn Codex was given, in order. */
function turnInputs(world: World): readonly (JsonValue | undefined)[] {
  return world.codex.calls.filter((call) => call.method === "turn/start").map((call) => call.params.input);
}

function resultsOf(world: World): readonly JsonRecord[] {
  return world.emitted.filter((frame) => frame.type === "result");
}

async function initialized(world: World): Promise<void> {
  world.stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(world.emitted, "init-1") !== undefined, "initialize answered");
}

async function firstMessageRunning(world: World): Promise<void> {
  await initialized(world);
  world.stdin.push(userLine("u-1"));
  await waitUntil(() => world.given.includes("u-1"), "the first message's turn running");
}

/** The turn id Codex gave `given`: turns are numbered in the order Codex was given them; renames are not turns. */
function turnIdOf(expected: readonly string[], given: string): string {
  return `turn-${expected.filter((entry) => entry !== RENAME).indexOf(given) + 1}`;
}

/**
 * Ends each turn Codex is given as it starts, except one the session itself is stopping, until every message has its
 * answer; `answeredBefore` messages were answered without being given to Codex.
 */
async function finishEveryTurn(
  world: World,
  expected: readonly string[],
  stopped: string | undefined,
  answeredBefore = 0,
): Promise<void> {
  const turns = expected.filter((entry) => entry !== RENAME);
  for (const [at, given] of turns.entries()) {
    const turnId = `turn-${at + 1}`;
    await waitUntil(
      () => world.given.filter((entry) => entry !== RENAME).length > at,
      `Codex given ${given}`,
    );
    if (given === stopped) {
      await waitUntil(() => world.ended.has(turnId), `${given}'s turn stopped by the session`);
    } else {
      endTurn(world, turnId);
    }
  }
  const messages = turns.length;
  await waitUntil(() => resultsOf(world).length === messages + answeredBefore, "every message answered");
}

export type { Edges, Gate, World };
export {
  DEFAULT_EDGES,
  EARLIER_CONVERSATION,
  endTurn,
  finishEveryTurn,
  firstMessageRunning,
  gate,
  initialized,
  interruptedTurns,
  openWorld,
  RENAME,
  renameLine,
  resultsOf,
  sendNowLine,
  turnIdOf,
  turnInputs,
  userLine,
};
