import { expect, test } from "bun:test";
import { controlLine, createLineStream, findControlReply } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { parseClaudeArgs } from "../acp/acp-args.policy.ts";
import { recordField, stringField } from "../acp/acp-json.policy.ts";
import type { FakeRpc } from "./_codex-fake-rpc.ts";
import { createFakeCodex } from "./_codex-fake-server.ts";
import type { CodexSessionDeps } from "./codex.types.ts";
import { CODEX_MODEL_PREFIX } from "./codex-protocol.policy.ts";
import { runCodexSession } from "./codex-session.service.ts";

/*
 * Claude Desktop sends a session's program a `set_model` naming the model it was launched on, 1-2 s after the launcher
 * started it, and the name may differ only by a context-window tag. The session's first message (its brief) must go
 * through that switch as if it never came: one turn, never interrupted, restarted or sent again, whether the switch
 * arrives before the brief's turn starts, while it runs, or after it ended.
 */

const LAUNCH_MODEL = "claude-oai--6.2-sol";
const TAGGED_MODEL = "claude-oai--6.2-sol[1m]";
const UPSTREAM_MODEL = "gpt-6.2-sol";
const BRIEF = "Brief: summarize the open pull requests";
const CLOCK_START = 1_700_000_000_000;
const CLOCK_STEP = 50;

type Timing = "before the turn" | "during the turn" | "after the turn";

interface SwitchRun {
  readonly codex: FakeRpc;
  readonly emitted: JsonRecord[];
  readonly reply: JsonRecord | undefined;
  /** Whether the turn's result had been written at the moment `set_model` was answered. */
  readonly isTurnOverAtReply: boolean;
}

function callsOf(codex: FakeRpc, method: string): JsonRecord[] {
  return codex.calls.filter((call) => call.method === method).map((call) => call.params);
}

function turnResults(run: SwitchRun): JsonRecord[] {
  return run.emitted.filter((line) => line.type === "result");
}

/** A `codex app-server` that lists its models and runs a turn to its end when `isTurnHeld` is not set. */
function createCodex(isTurnHeld: boolean): FakeRpc {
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
              id: UPSTREAM_MODEL,
              model: UPSTREAM_MODEL,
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
      if (!isTurnHeld) {
        self.emit({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { delta: "Done." } });
        self.emit({
          jsonrpc: "2.0",
          method: "turn/completed",
          params: { turn: { id: "turn-1", status: "completed" } },
        });
      }
      return { kind: "result", result: { turn: { id: "turn-1" } } };
    }
    return { kind: "result", result: {} };
  });
}

function createDeps(codex: FakeRpc, emitted: JsonRecord[]): CodexSessionDeps {
  let seq = 0;
  let clock: number = CLOCK_START;
  return {
    cwd: "/workspace/project",
    prefix: CODEX_MODEL_PREFIX,
    launch: parseClaudeArgs([`--model=${LAUNCH_MODEL}`, "--session-id=desktop-codex-same-model"]),
    now: (): number => {
      clock += CLOCK_STEP;
      return clock;
    },
    uuid: (): string => {
      seq += 1;
      return `c-${seq}`;
    },
    writeLine: (line: JsonRecord): void => {
      emitted.push(line);
    },
    log: (): void => undefined,
    startCodex: () => Promise.resolve({ connection: codex.connection, reason: "" }),
    startSdkBridge: () =>
      Promise.resolve({ urlPrefix: "http://127.0.0.1:42000/mcp", token: "t", close: (): void => undefined }),
    openTranscript: () => ({
      readExisting: () => Promise.resolve(undefined),
      appendLine: () => Promise.resolve(),
    }),
    openSessionRecord: () => ({ write: () => Promise.resolve(), remove: () => Promise.resolve() }),
    sessionMap: {
      read: () => Promise.resolve(undefined),
      write: () => Promise.resolve(),
    },
  };
}

/** Runs the brief's turn on a fake `codex app-server` and sends `set_model` at the given moment of it. */
async function runWithSetModel(timing: Timing, model: string): Promise<SwitchRun> {
  const codex = createCodex(timing === "during the turn");
  const emitted: JsonRecord[] = [];
  const stdin = createLineStream();
  const running = runCodexSession(createDeps(codex, emitted), stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(emitted, "init-1") !== undefined, "the initialize reply");
  const switchModel = async (): Promise<boolean> => {
    stdin.push(controlLine("model-1", { subtype: "set_model", model }));
    await waitUntil(() => findControlReply(emitted, "model-1") !== undefined, "the set_model reply");
    return emitted.some((line) => line.type === "result");
  };
  const brief = (): void => {
    stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: BRIEF } });
  };
  const turnEnded = (): Promise<void> =>
    waitUntil(() => emitted.some((line) => line.type === "result"), "the turn's result");
  let isTurnOverAtReply = false;
  if (timing === "before the turn") {
    isTurnOverAtReply = await switchModel();
    brief();
    await turnEnded();
  } else if (timing === "during the turn") {
    brief();
    await waitUntil(() => codex.calls.some((call) => call.method === "turn/start"), "the brief's turn/start");
    isTurnOverAtReply = await switchModel();
    codex.emit({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "thread-codex-1", turnId: "turn-1", turn: { id: "turn-1", status: "completed" } },
    });
    await turnEnded();
  } else {
    brief();
    await turnEnded();
    isTurnOverAtReply = await switchModel();
  }
  stdin.end();
  await running;
  return { codex, emitted, reply: findControlReply(emitted, "model-1"), isTurnOverAtReply };
}

/** What happened to the brief's turn, as plain facts a test compares whole. */
function outcomeOf(run: SwitchRun): {
  readonly isSwitchAnswered: boolean;
  readonly turnsStarted: number;
  readonly isBriefInTurn: boolean;
  readonly turnModel: unknown;
  readonly threadsStarted: number;
  readonly threadsResumed: number;
  readonly interruptsSent: number;
  readonly resultErrors: unknown[];
  readonly isTurnOverAtReply: boolean;
} {
  const turns = callsOf(run.codex, "turn/start");
  return {
    isSwitchAnswered: stringField(recordField(run.reply, "response"), "subtype") === "success",
    turnsStarted: turns.length,
    isBriefInTurn: JSON.stringify(turns[0]?.input).includes(BRIEF),
    turnModel: turns[0]?.model,
    threadsStarted: callsOf(run.codex, "thread/start").length,
    threadsResumed: callsOf(run.codex, "thread/resume").length,
    interruptsSent: callsOf(run.codex, "turn/interrupt").length,
    resultErrors: turnResults(run).map((line) => line.is_error),
    isTurnOverAtReply: run.isTurnOverAtReply,
  };
}

const INTACT: Omit<ReturnType<typeof outcomeOf>, "isTurnOverAtReply"> = {
  isSwitchAnswered: true,
  turnsStarted: 1,
  isBriefInTurn: true,
  turnModel: UPSTREAM_MODEL,
  threadsStarted: 1,
  threadsResumed: 0,
  interruptsSent: 0,
  resultErrors: [false],
};

test("a same-model set_model with only a window tag, sent before the brief's turn starts, is answered and the brief runs once on the same model", async () => {
  const run = await runWithSetModel("before the turn", TAGGED_MODEL);

  expect(outcomeOf(run)).toEqual({ ...INTACT, isTurnOverAtReply: false });
});

test("a same-model set_model with only a window tag, sent while the brief's turn runs, is answered before the turn ends and the turn finishes once", async () => {
  const run = await runWithSetModel("during the turn", TAGGED_MODEL);

  expect(outcomeOf(run)).toEqual({ ...INTACT, isTurnOverAtReply: false });
});

test("a same-model set_model with only a window tag, sent after the brief's turn ended, is answered and starts no further turn", async () => {
  const run = await runWithSetModel("after the turn", TAGGED_MODEL);

  expect(outcomeOf(run)).toEqual({ ...INTACT, isTurnOverAtReply: true });
});

test("a set_model naming the launch model exactly, sent while the brief's turn runs, leaves the turn running and it finishes once", async () => {
  const run = await runWithSetModel("during the turn", LAUNCH_MODEL);

  expect(outcomeOf(run)).toEqual({ ...INTACT, isTurnOverAtReply: false });
});
