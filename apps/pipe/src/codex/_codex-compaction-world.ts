import { controlLine, createLineStream, parsedRecord } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { parseClaudeArgs } from "../acp/acp-args.policy.ts";
import { recordField, stringField, wireObject } from "../acp/acp-json.policy.ts";
import { createFakeCodex, type FakeCodex } from "./_codex-fake-server.ts";
import type { CodexSessionDeps } from "./codex.types.ts";
import type { CodexAnswer } from "./codex-connection.types.ts";
import { CODEX_MODEL_PREFIX } from "./codex-protocol.policy.ts";
import { runCodexSession } from "./codex-session.service.ts";

/*
 * A Codex conversation for the compaction tests: a fake `codex app-server` at the edge, a fake rollout file and an
 * in-memory Claude transcript, and the steps Codex takes in a turn (replies, commands, model calls, compactions).
 */

const ROLLOUT_PATH = "/home/user/.codex/sessions/2026/11/24/rollout-thread-codex-1.jsonl";
const TRANSCRIPT_PATH = "/home/user/.claude/projects/-workspace-project/desktop-codex-1.jsonl";
const COMPACTED_AT = "2026-11-24T09:30:00.000Z";
const FRESH_INPUT_TOKENS = 515;
const OUTPUT_TOKENS = 99;
const PRE_TOKENS = 449_766;
const SECOND_PRE_TOKENS = 301_200;
const POST_TOKENS = 61_854;
const WINDOW = 1_000_000;
const CLOCK_LEAD_MS = 60_000;
const CLOCK_STEP_MS = 10;

interface CodexWorld {
  readonly codex: FakeCodex;
  readonly emitted: JsonRecord[];
  readonly transcriptLines: string[];
  readonly stdin: ReturnType<typeof createLineStream>;
  readonly running: Promise<void>;
  answerTurnStart(): void;
}

function harnessDeps(options: {
  readonly codex: FakeCodex;
  rollout(): string | undefined;
  readonly emitted: JsonRecord[];
  readonly transcriptLines: string[];
}): CodexSessionDeps {
  let seq = 0;
  let clock = Date.parse(COMPACTED_AT) - CLOCK_LEAD_MS;
  return {
    cwd: "/workspace/project",
    prefix: CODEX_MODEL_PREFIX,
    realFolderOf: (path: string): string => path,
    saveAttached: (): string => "/attached/file",
    moveSession: (): void => undefined,
    launch: parseClaudeArgs(["--model=claude-oai--6.2-sol", "--session-id=desktop-codex-1"]),
    now: (): number => {
      clock += CLOCK_STEP_MS;
      return clock;
    },
    uuid: (): string => {
      seq += 1;
      return `c-${seq}`;
    },
    writeLine: (line: JsonRecord): void => {
      options.emitted.push(line);
    },
    log: (): void => undefined,
    startCodex: () => Promise.resolve({ connection: options.codex.connection, reason: "" }),
    startSdkBridge: () =>
      Promise.resolve({ urlPrefix: "http://127.0.0.1:42000/mcp", token: "t", close: (): void => undefined }),
    openTranscript: () => ({
      readExisting: () => Promise.resolve(options.transcriptLines.join("\n") || undefined),
      appendLine: (line: string): Promise<void> => {
        options.transcriptLines.push(line);
        return Promise.resolve();
      },
    }),
    openSessionRecord: () => ({ write: () => Promise.resolve(), remove: () => Promise.resolve() }),
    readRolloutTail: (path: string): Promise<string | undefined> => {
      if (path !== ROLLOUT_PATH) {
        return Promise.resolve(undefined);
      }
      return Promise.resolve(options.rollout());
    },
    transcriptPathOf: () => TRANSCRIPT_PATH,
  };
}

async function startTurn(
  rollout: () => string | undefined,
  options?: { readonly isStartHeld?: boolean; readonly firstMarks?: JsonRecord },
): Promise<CodexWorld> {
  const turn = Promise.withResolvers<CodexAnswer>();
  const codex = createFakeCodex((method) => {
    if (method === "thread/start" || method === "thread/read") {
      return { kind: "result", result: { thread: { id: "thread-codex-1", path: ROLLOUT_PATH } } };
    }
    if (method === "turn/start") {
      return turn.promise;
    }
    return { kind: "result", result: {} };
  });
  const emitted: JsonRecord[] = [];
  const transcriptLines: string[] = [];
  const stdin = createLineStream();
  const running = runCodexSession(harnessDeps({ codex, rollout, emitted, transcriptLines }), stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push({
    type: "user",
    uuid: "u-1",
    ...options?.firstMarks,
    message: { role: "user", content: "Run the suites" },
  });
  await waitUntil(() => codex.calls.some((call) => call.method === "turn/start"));
  const answerTurnStart = (): void => {
    turn.resolve({ kind: "result", result: { turn: { id: "turn-1" } } });
  };
  if (options?.isStartHeld !== true) {
    answerTurnStart();
    await waitUntil(() => codex.hasStarted("turn-1"), "Codex start the turn");
  }
  return { codex, emitted, transcriptLines, stdin, running, answerTurnStart };
}

function notify(world: CodexWorld, method: string, params: JsonRecord): void {
  world.codex.emit({
    jsonrpc: "2.0",
    method,
    params: { threadId: "thread-codex-1", turnId: "turn-1", ...params },
  });
}

async function say(world: CodexWorld, text: string): Promise<void> {
  notify(world, "item/agentMessage/delta", { delta: text });
  await waitUntil(() => JSON.stringify(world.emitted).includes(text));
}

async function runCommand(world: CodexWorld, id: string): Promise<void> {
  notify(world, "item/started", { item: { id, type: "commandExecution", command: "bun test" } });
  notify(world, "item/completed", {
    item: { id, type: "commandExecution", status: "completed", aggregatedOutput: "mac: pass" },
  });
  await waitUntil(() => world.transcriptLines.some((line) => line.includes(`"tool_use_id":"${id}"`)));
}

function reportUsage(world: CodexWorld, last: JsonRecord): void {
  notify(world, "thread/tokenUsage/updated", {
    tokenUsage: { modelContextWindow: WINDOW, last, total: last },
  });
}

/** A model call Codex reports: its input counts the cached tokens, and its total is what the thread holds. */
function modelCall(world: CodexWorld, totalTokens: number): void {
  const inputTokens = totalTokens - OUTPUT_TOKENS;
  const cachedInputTokens = inputTokens - FRESH_INPUT_TOKENS;
  reportUsage(world, {
    totalTokens,
    inputTokens,
    cachedInputTokens,
    cacheWriteInputTokens: 0,
    outputTokens: OUTPUT_TOKENS,
  });
}

/** Codex compacts: the thread's new size (no model call), and the `contextCompaction` item, in either order. */
function compact(world: CodexWorld, options?: { readonly isItemFirst: boolean }): void {
  const shrink = (): void =>
    reportUsage(world, { totalTokens: POST_TOKENS, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 });
  if (options?.isItemFirst !== true) {
    shrink();
  }
  notify(world, "item/completed", { item: { id: "compaction-1", type: "contextCompaction" } });
  if (options?.isItemFirst === true) {
    shrink();
  }
}

async function endTurn(world: CodexWorld): Promise<void> {
  notify(world, "turn/completed", { turn: { id: "turn-1", status: "completed" } });
  await waitUntil(() => world.emitted.some((line) => line.type === "result"));
  world.stdin.end();
  await world.running;
}

function rolloutLine(type: string, payload: JsonRecord): string {
  return JSON.stringify({ timestamp: COMPACTED_AT, type, payload });
}

/** A rollout's end as Codex writes it: its last reply, then the compaction with what it kept. */
function rolloutWithCompaction(): string {
  const injected = {
    type: "message",
    role: "user",
    content: [{ type: "input_text", text: "# AGENTS.md rules" }],
  };
  const asked = { type: "message", role: "user", content: [{ type: "input_text", text: "Run the suites" }] };
  return [
    '{"timestamp":"2026-11-24T09:2', // a line the tail read cut in half
    rolloutLine("response_item", {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "Mac passed; linux is next." }],
    }),
    rolloutLine(
      "compacted",
      wireObject([
        ["message", ""],
        [
          "replacement_history",
          [
            { type: "message", role: "developer", content: [{ type: "input_text", text: "You are Codex." }] },
            injected,
            asked,
            wireObject([
              ["type", "compaction"],
              ["encrypted_content", "gAAAAABq-encrypted"],
            ]),
          ],
        ],
        ["replacement_history_metadata", [{}, {}, wireObject([["user_input_order", 0]]), {}]],
        ["resume_metadata", wireObject([["last_started_turn_id", "turn-1"]])],
      ]),
    ),
  ].join("\n");
}

function transcriptRecords(world: CodexWorld): JsonRecord[] {
  return world.transcriptLines
    .map((line) => parsedRecord(line))
    .filter((line): line is JsonRecord => line !== undefined);
}

function boundariesOf(world: CodexWorld): JsonRecord[] {
  return transcriptRecords(world).filter((line) => line.subtype === "compact_boundary");
}

function summaryTextOf(world: CodexWorld): string {
  const summary = transcriptRecords(world).find((line) => line.isCompactSummary === true);
  return stringField(recordField(summary, "message"), "content") ?? "";
}

export type { CodexWorld };
export {
  boundariesOf,
  compact,
  endTurn,
  modelCall,
  notify,
  POST_TOKENS,
  PRE_TOKENS,
  rolloutWithCompaction,
  runCommand,
  SECOND_PRE_TOKENS,
  say,
  startTurn,
  summaryTextOf,
  TRANSCRIPT_PATH,
  transcriptRecords,
};
