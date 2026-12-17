import { controlLine, createLineStream, findControlReply, type LineStream } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { AcpAnswer, JsonRecord } from "../acp/acp.types.ts";
import { parseClaudeArgs } from "../acp/acp-args.policy.ts";
import { stringField } from "../acp/acp-json.policy.ts";
import { createFakeCodex, type FakeCodex, NO_ACTIVE_TURN } from "./_codex-fake-server.ts";
import type { CodexSessionDeps } from "./codex.types.ts";
import { CODEX_MODEL_PREFIX } from "./codex-protocol.policy.ts";
import { runCodexSession } from "./codex-session.service.ts";

/*
 * A Codex session whose app-server holds `turn/started` back until the test sends it, as codex-cli 0.170.0 sends it
 * 130-260 ms after `turn/start`'s answer on a thread's first turn, and can hold that answer too. Turns are numbered
 * `turn-1`, `turn-2`, … in the order Codex is given them. What Codex does with a `turn/interrupt` it takes for a running
 * turn is the world's `onInterrupt`: stop the turn, end it first and then refuse, or refuse while it runs.
 */

/** What Codex does with a `turn/interrupt` for a turn it has started. */
type OnInterrupt = "stops" | "ends-first" | "refuses";

/** A refusal Codex 0.170.0 never gives for a running turn, for a world where it refuses one anyway. */
const UNEXPECTED_REFUSAL = { code: -32_603, message: "interrupt is not available now" } as const;

interface StartWorld {
  readonly codex: FakeCodex;
  readonly emitted: JsonRecord[];
  readonly logs: string[];
  readonly stdin: LineStream;
  readonly running: Promise<void>;
  /** Codex answers its `turn`-th `turn/start` now, when the world holds the answer. */
  answerTurnStart(turn: number): void;
}

function completion(turnId: string, status: string, error?: string): JsonRecord {
  let turnError: JsonRecord | null = null;
  if (error !== undefined) {
    turnError = { message: error };
  }
  return {
    jsonrpc: "2.0",
    method: "turn/completed",
    params: { threadId: "thread-1", turn: { id: turnId, status, error: turnError } },
  };
}

function interruptAnswer(codex: FakeCodex, turnId: string, onInterrupt: OnInterrupt): AcpAnswer {
  if (onInterrupt === "refuses") {
    return { kind: "refused", ...UNEXPECTED_REFUSAL };
  }
  if (onInterrupt === "ends-first") {
    codex.emit(completion(turnId, "completed"));
    return { kind: "refused", ...NO_ACTIVE_TURN };
  }
  codex.emit(completion(turnId, "interrupted"));
  return { kind: "result", result: {} };
}

function startWorldCodex(
  options: { readonly isAnswerHeld: boolean; readonly onInterrupt: OnInterrupt },
  answers: Map<number, PromiseWithResolvers<void>>,
): FakeCodex {
  let turns = 0;
  return createFakeCodex(
    async (method, params, codex): Promise<AcpAnswer> => {
      if (method === "thread/start") {
        return { kind: "result", result: { thread: { id: "thread-1" } } };
      }
      if (method === "turn/start") {
        turns += 1;
        const turnId = `turn-${turns}`;
        if (options.isAnswerHeld) {
          const held = Promise.withResolvers<void>();
          answers.set(turns, held);
          await held.promise;
        }
        return { kind: "result", result: { turn: { id: turnId } } };
      }
      if (method === "turn/interrupt") {
        return interruptAnswer(codex, stringField(params, "turnId") ?? "", options.onInterrupt);
      }
      return { kind: "result", result: {} };
    },
    { isTurnStartedHeld: true },
  );
}

function sessionDeps(world: Pick<StartWorld, "codex" | "emitted" | "logs">): CodexSessionDeps {
  let seq = 0;
  return {
    cwd: "/workspace/project",
    prefix: CODEX_MODEL_PREFIX,
    launch: parseClaudeArgs(["--model=claude-oai--6.2-sol", "--session-id=desktop-turn-start"]),
    now: () => Date.now(),
    uuid: (): string => {
      seq += 1;
      return `c-${seq}`;
    },
    writeLine: (line: JsonRecord): void => {
      world.emitted.push(line);
    },
    log: (line: string): void => {
      world.logs.push(line);
    },
    startCodex: () => Promise.resolve({ connection: world.codex.connection, reason: "" }),
    startSdkBridge: () =>
      Promise.resolve({ urlPrefix: "http://127.0.0.1:1/mcp", token: "t", close: (): void => undefined }),
    openTranscript: () => ({
      readExisting: () => Promise.resolve(undefined),
      appendLine: (): Promise<void> => Promise.resolve(),
    }),
    openSessionRecord: () => ({ write: () => Promise.resolve(), remove: () => Promise.resolve() }),
  };
}

function openStartWorld(options: {
  readonly isAnswerHeld: boolean;
  readonly onInterrupt: OnInterrupt;
}): StartWorld {
  const answers = new Map<number, PromiseWithResolvers<void>>();
  const parts = { codex: startWorldCodex(options, answers), emitted: [], logs: [] };
  const stdin = createLineStream();
  const running = runCodexSession(sessionDeps(parts), stdin.iterable);
  const answerTurnStart = (turn: number): void => answers.get(turn)?.resolve();
  return { ...parts, stdin, running, answerTurnStart };
}

function userLine(uuid: string): JsonRecord {
  return { type: "user", uuid, message: { role: "user", content: `message ${uuid}` } };
}

function callsOf(world: StartWorld, method: string): readonly JsonRecord[] {
  return world.codex.calls.filter((call) => call.method === method).map((call) => call.params);
}

function resultsOf(world: StartWorld): readonly JsonRecord[] {
  return world.emitted.filter((frame) => frame.type === "result");
}

/** The session is initialized and Codex is given the person's message `u-1` as `turn-1`. */
async function firstTurnGiven(world: StartWorld): Promise<void> {
  world.stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(world.emitted, "init-1") !== undefined, "initialize answered");
  world.stdin.push(userLine("u-1"));
  await waitUntil(() => callsOf(world, "turn/start").length === 1, "turn/start for u-1");
}

/** The person presses Stop, and Desktop's answer comes at once. */
async function pressStop(world: StartWorld, requestId: string): Promise<void> {
  world.stdin.push(controlLine(requestId, { subtype: "interrupt" }));
  await waitUntil(() => findControlReply(world.emitted, requestId) !== undefined, "Stop answered");
}

async function closeWorld(world: StartWorld): Promise<void> {
  world.stdin.end();
  await world.running;
}

export type { OnInterrupt, StartWorld };
export {
  callsOf,
  closeWorld,
  completion,
  firstTurnGiven,
  openStartWorld,
  pressStop,
  resultsOf,
  UNEXPECTED_REFUSAL,
  userLine,
};
