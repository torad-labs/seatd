import type { JsonRecord } from "../acp/acp.types.ts";
import { recordField, stringField } from "../acp/acp-json.policy.ts";
import { createFakeRpc, type FakeRpc } from "./_codex-fake-rpc.ts";
import type { CodexAnswer } from "./codex-connection.types.ts";

/*
 * Codex's app-server at the test edge, with the turn lifecycle codex-cli 0.170.0 has: a turn `turn/start` names is not
 * running until Codex says `turn/started`, which it sends after its answer (130-260 ms on a thread's first turn, a few
 * ms on later ones), and before anything else it says of that turn. Until then, and once the turn has completed,
 * `turn/interrupt` for it is refused as Codex refuses it. The test's own responder answers every other request, and a
 * test can hold `turn/started` back and send it when it chooses.
 */

/** Codex 0.170.0's refusal of `turn/interrupt` for a turn it is not running. */
const NO_ACTIVE_TURN = { code: -32_600, message: "no active turn to interrupt" } as const;

interface FakeCodex extends FakeRpc {
  /** Sends `turn/started` for `turnId` now, unless it already started or ended. */
  startTurn(turnId: string): void;
  /** Whether Codex has said `turn/started` for `turnId`. */
  hasStarted(turnId: string): boolean;
}

type Responder = (method: string, params: JsonRecord, codex: FakeCodex) => Promise<CodexAnswer> | CodexAnswer;

interface FakeCodexOptions {
  /** `turn/started` is sent only when the test calls `startTurn`; a turn the test ends first never started. */
  readonly isTurnStartedHeld?: boolean;
}

/** The turn a notice speaks of, by its `turnId` or its `turn`'s id. */
function turnNamedBy(message: JsonRecord): string | undefined {
  const params = recordField(message, "params");
  return stringField(params, "turnId") ?? stringField(recordField(params, "turn"), "id");
}

function createFakeCodex(respond: Responder, options?: FakeCodexOptions): FakeCodex {
  const named = new Map<string, string>();
  const running = new Set<string>();
  const over = new Set<string>();
  /** The thread the last turn was asked for in, for one Codex speaks of before it has named it. */
  let askedIn = "";
  let codex: FakeCodex | undefined;
  const nameTurn = (turnId: string | undefined, threadId: string): void => {
    if (turnId === undefined) {
      return;
    }
    named.set(turnId, threadId);
    if (options?.isTurnStartedHeld !== true) {
      // After the answer has reached the session, as Codex's own `turn/started` comes.
      setTimeout(() => codex?.startTurn(turnId), 0);
    }
  };
  const agy = createFakeRpc(async (method, params): Promise<CodexAnswer> => {
    const turnId = stringField(params, "turnId") ?? "";
    if (method === "turn/interrupt" && !running.has(turnId)) {
      return { kind: "refused", ...NO_ACTIVE_TURN };
    }
    if (codex === undefined) {
      return { kind: "ended" };
    }
    if (method === "turn/start") {
      askedIn = stringField(params, "threadId") ?? "";
    }
    const answer = await respond(method, params, codex);
    if (method === "turn/start" && answer.kind === "result") {
      nameTurn(stringField(recordField(answer.result, "turn"), "id"), askedIn);
    }
    return answer;
  });
  const startTurn = (turnId: string, threadId?: string): void => {
    if (running.has(turnId) || over.has(turnId)) {
      return;
    }
    running.add(turnId);
    agy.emit({
      jsonrpc: "2.0",
      method: "turn/started",
      params: {
        threadId: named.get(turnId) ?? threadId ?? askedIn,
        turn: { id: turnId, status: "inProgress", items: [] },
      },
    });
  };
  const emit = (message: JsonRecord): void => {
    const turnId = turnNamedBy(message);
    if (turnId !== undefined && message.method !== "turn/started" && options?.isTurnStartedHeld !== true) {
      startTurn(turnId, stringField(recordField(message, "params"), "threadId"));
    }
    if (turnId !== undefined && message.method === "turn/started") {
      running.add(turnId);
    }
    if (turnId !== undefined && message.method === "turn/completed") {
      running.delete(turnId);
      over.add(turnId);
    }
    agy.emit(message);
  };
  const hasStarted = (turnId: string): boolean => running.has(turnId) || over.has(turnId);
  codex = { ...agy, emit, startTurn, hasStarted };
  return codex;
}

/** A Codex whose one turn, `turn-1` of `thread-1`, runs until the test ends it; `onThread` runs as it opens the thread. */
function oneTurnCodex(onThread?: (codex: FakeCodex) => void): FakeCodex {
  return createFakeCodex((method, _params, self): CodexAnswer => {
    if (method === "thread/start") {
      onThread?.(self);
      return { kind: "result", result: { thread: { id: "thread-1" } } };
    }
    if (method === "turn/start") {
      return { kind: "result", result: { turn: { id: "turn-1", status: "inProgress" } } };
    }
    return { kind: "result", result: {} };
  });
}

/** A Codex that answers each turn as `onTurn` does with what the turn was given. */
function codexServer(
  onTurn: (input: string, self: FakeRpc) => CodexAnswer | Promise<CodexAnswer>,
): FakeCodex {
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

/** Turn `id` is over as soon as it is given. */
function completeTurn(self: FakeRpc, id: string, status = "completed"): CodexAnswer {
  self.emit({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id, status } } });
  return { kind: "result", result: { turn: { id } } };
}

/** A Codex that answers its one turn with `text`, after a word of what it is about to do. */
function answeringCodex(text: string): FakeCodex {
  return createFakeCodex((method, _params, self): CodexAnswer => {
    if (method === "thread/start") {
      return { kind: "result", result: { thread: { id: "thread-aside" } } };
    }
    if (method === "turn/start") {
      for (const said of ["Let me look.", text]) {
        self.emit({
          jsonrpc: "2.0",
          method: "item/agentMessage/delta",
          params: { threadId: "thread-aside", turnId: "turn-aside", itemId: said, delta: said },
        });
      }
      self.emit({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { threadId: "thread-aside", turn: { id: "turn-aside", status: "completed" } },
      });
      return { kind: "result", result: { turn: { id: "turn-aside" } } };
    }
    return { kind: "result", result: {} };
  });
}

export type { FakeCodex };
export { answeringCodex, codexServer, completeTurn, createFakeCodex, NO_ACTIVE_TURN, oneTurnCodex };
