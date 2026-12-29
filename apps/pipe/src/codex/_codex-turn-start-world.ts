import { controlLine, findControlReply } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { parseClaudeArgs } from "../acp/acp-args.policy.ts";
import { stringField } from "../acp/acp-json.policy.ts";
import { type CodexEventsWorld, launchCodexWorld } from "./_codex-events-world.ts";
import { createFakeCodex, type FakeCodex, NO_ACTIVE_TURN } from "./_codex-fake-server.ts";
import { userLine } from "./_codex-send-now-world.ts";
import type { CodexAnswer } from "./codex-connection.types.ts";

/*
 * A Codex session whose app-server holds `turn/started` back until the test sends it, as codex-cli 0.170.0 sends it
 * 130-260 ms after `turn/start`'s answer on a thread's first turn, and can hold that answer too. Turns are numbered
 * `turn-1`, `turn-2`, … in the order Codex is given them. What Codex does with a `turn/interrupt` for a turn it has
 * started is the world's `onInterrupt`: stop it; or, the turn having just ended, refuse after its `turn/completed`
 * (`ends-first`) or before it, the test sending the turn's end (`ended`). A world given an earlier conversation another
 * model ran resumes it, so Codex is handed it alongside the first user message.
 */

/** What Codex does with a `turn/interrupt` for a turn it has started. */
type OnInterrupt = "stops" | "ends-first" | "ended";

interface StartWorldOptions {
  readonly isAnswerHeld: boolean;
  readonly onInterrupt: OnInterrupt;
  /** The transcript of a conversation another model ran, which the session resumes. */
  readonly earlier?: string;
  /** The Desktop session's id, for a test that names it; else the world's own. */
  readonly sessionId?: string;
  /** Called with each record the session writes to its Claude transcript, for a test that follows them. */
  onRecord?(line: string): void;
}

interface StartWorld extends CodexEventsWorld {
  readonly codex: FakeCodex;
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

function interruptAnswer(codex: FakeCodex, turnId: string, onInterrupt: OnInterrupt): CodexAnswer {
  if (onInterrupt === "ended") {
    return { kind: "refused", ...NO_ACTIVE_TURN };
  }
  if (onInterrupt === "ends-first") {
    codex.emit(completion(turnId, "completed"));
    return { kind: "refused", ...NO_ACTIVE_TURN };
  }
  codex.emit(completion(turnId, "interrupted"));
  return { kind: "result", result: {} };
}

function startWorldCodex(
  options: StartWorldOptions,
  answers: Map<number, PromiseWithResolvers<void>>,
): FakeCodex {
  let turns = 0;
  return createFakeCodex(
    async (method, params, codex): Promise<CodexAnswer> => {
      if (method === "thread/start" || method === "thread/resume") {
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

function openStartWorld(options: StartWorldOptions): StartWorld {
  const { earlier, sessionId = "desktop-turn-start", onRecord } = options;
  const answers = new Map<number, PromiseWithResolvers<void>>();
  const codex = startWorldCodex(options, answers);
  const transcript: string[] = [];
  let session = `--session-id=${sessionId}`;
  if (earlier !== undefined) {
    transcript.push(earlier);
    session = `--resume=${sessionId}`;
  }
  const world = launchCodexWorld([codex], [], {
    launch: parseClaudeArgs(["--model=claude-oai--6.2-sol", session]),
    transcript,
    ...(onRecord !== undefined && { onRecord }),
  });
  return { ...world, codex, answerTurnStart: (turn: number): void => answers.get(turn)?.resolve() };
}

function callsOf(world: StartWorld, method: string): readonly JsonRecord[] {
  return world.codex.calls.filter((call) => call.method === method).map((call) => call.params);
}

/** Codex says `turn/started` for `turnId`, and the session has taken it (its lines are handled in one pass). */
async function codexStarts(world: StartWorld, turnId: string): Promise<void> {
  world.codex.startTurn(turnId);
  await Bun.sleep(0);
}

/** The session is initialized and Codex is given its first turn: `u-1`, including any prior history. */
async function firstTurnGiven(world: StartWorld): Promise<void> {
  await waitUntil(() => findControlReply(world.emitted, "init-1") !== undefined, "initialize answered");
  world.stdin.push(userLine("u-1"));
  await waitUntil(() => callsOf(world, "turn/start").length === 1, "the first turn/start");
}

/** The text of what Codex was given in its `turn`-th turn (from 1). */
function inputOf(world: StartWorld, turn: number): string {
  return JSON.stringify(callsOf(world, "turn/start")[turn - 1]?.input ?? null);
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

export type { StartWorld };
export { callsOf, closeWorld, codexStarts, completion, firstTurnGiven, inputOf, openStartWorld, pressStop };
