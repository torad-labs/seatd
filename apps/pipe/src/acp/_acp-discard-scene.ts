import { controlLine, createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import { createFakeAgy, ROSTER_RESULT, updateOf } from "./_acp-fake-connection.ts";
import { createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import { createSteerableAgy, type SteerWorld, startTurn, wasDrawn } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpSessionDeps, AgentAnswer, JsonRecord, WakeupTranscriptStep } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";
import { parseWakeupStepsFromChunk } from "./acp-wakeup.policy.ts";

/*
 * The scene for an attempt at a reply that `agy` throws away: its own records as it wrote them on November 29,
 * November 30 and December 3, 2026 (a reply step marked failed or left empty, the note that it tries again, the
 * reply that stood), a session to read them in, and what Desktop was then told and given.
 */

const REPLY_SETTLE_MS = 25;
const QUIET_MS = 40;
/** Past the reply's settle and a reply's quiet, both far short of the wait for `agy` to try again. */
const PAST_A_REPLYS_WAITS_MS = 140;
/** A wait for `agy` to try again short enough to run out in a test. */
const SHORT_RETRY_WAIT_MS = 60;
/** A wait for `agy` to try again long enough for a message to be sent in it, and a pause that outlasts the wait. */
const LONG_RETRY_WAIT_MS = 100;
const PAST_THE_LONG_WAIT_MS = 180;
const END_TURN: AgentAnswer = { kind: "result", result: { stopReason: "end_turn" } };
const ATTEMPT_STEP = 6;
const RETRY_NOTE_STEP = 7;
const REPLY_STEP = 8;

/** A reply step as `agy` writes it, with the fields the case gives it. */
function replyStep(
  stepIndex: number,
  status: string,
  fields: readonly (readonly [string, string])[],
): JsonRecord {
  return wireObject([
    ["step_index", stepIndex],
    ["source", "MODEL"],
    ["type", "PLANNER_RESPONSE"],
    ["status", status],
    ["model", "gemini-4-neon-high"],
    ...fields,
  ]);
}

/** A step in which `agy` calls a tool, which is no reply and ends no turn. */
function toolStep(stepIndex: number): JsonRecord {
  return wireObject([
    ["step_index", stepIndex],
    ["source", "MODEL"],
    ["type", "PLANNER_RESPONSE"],
    ["status", "DONE"],
    ["tool_calls", [{ name: "run_command", args: wireObject([["CommandLine", "bun test"]]) }]],
  ]);
}

/** `agy`'s note that an attempt or a model call failed; it writes one before each new try, and before giving up. */
function note(stepIndex: number, error: string): JsonRecord {
  return wireObject([
    ["step_index", stepIndex],
    ["source", "SYSTEM"],
    ["type", "ERROR_MESSAGE"],
    ["status", "DONE"],
    ["error", error],
  ]);
}

/** What the scene's `agy` says as the turn opens, before any attempt. */
const OPENING = "Suite started.";
const ATTEMPT = "one\ntwo\nthree";
const FILTERED = "response was blocked by content safety filters: The generated content was filtered.";
const BLOCKED = replyStep(ATTEMPT_STEP, "ERROR", [
  ["error", FILTERED],
  ["content", ATTEMPT],
]);
/** `agy` keeps the start and the end of a long step's text and says how much it left out between them. */
const BLOCKED_AND_CUT = replyStep(ATTEMPT_STEP, "ERROR", [
  ["error", FILTERED],
  ["content", "one\n<truncated 5 bytes>\nthree"],
]);
const TOO_LONG = replyStep(ATTEMPT_STEP, "ERROR", [
  ["error", "response exceeded the output token limit"],
  ["thinking", "Listing every file in full."],
]);
const EMPTY = replyStep(ATTEMPT_STEP, "DONE", []);
const TRIES_AGAIN = note(RETRY_NOTE_STEP, "A response attempt was discarded.\nRetries remaining: 3");
const MODEL_ERROR = "API error (attempt 8): RESOURCE_EXHAUSTED (code 429)";
const STOOD = "One\nTwo\nThree";
const REPLY_THAT_STOOD = replyStep(REPLY_STEP, "DONE", [["content", STOOD]]);

/** The report of a background task of `agy`'s that wakes it, as its transcript writes it. */
const WAKE = wireObject([
  ["step_index", ATTEMPT_STEP - 1],
  ["source", "SYSTEM"],
  ["type", "SYSTEM_MESSAGE"],
  ["status", "DONE"],
  [
    "content",
    "<SYSTEM_MESSAGE>\n[Message] sender=agy-sess-1/task-5 priority=MESSAGE_PRIORITY_HIGH " +
      'content=Task id "agy-sess-1/task-5" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>',
  ],
]);

/** `agy` writes the records to its transcript, and the bridge reads them. */
function agyWrites(world: SteerWorld, records: readonly JsonRecord[]): void {
  for (const step of stepsOf(...records)) {
    world.wakeup.emit(step);
  }
}

/** The steps of the records `agy` writes. */
function stepsOf(...records: readonly JsonRecord[]): readonly WakeupTranscriptStep[] {
  return parseWakeupStepsFromChunk(records.map((record) => JSON.stringify(record)).join("\n"));
}

/** The text as it stands in a frame sent to Desktop: line ends and all. */
function framed(text: string): string {
  return JSON.stringify(text).slice(1, -1);
}

async function agyStreams(world: SteerWorld, kind: string, text: string): Promise<void> {
  world.agy.emit(updateOf({ sessionUpdate: kind, content: { type: "text", text } }));
  await waitUntil(() => wasDrawn(world, framed(text)));
}

function resultsOf(world: SteerWorld): readonly JsonRecord[] {
  return world.harness.emitted.filter((line) => line.type === "result");
}

/** The text of each whole message Desktop was given, in order. */
function messagesOf(world: SteerWorld): readonly string[] {
  return world.harness.emitted
    .filter((line) => line.type === "assistant")
    .map((line) =>
      arrayField(recordField(line, "message"), "content")
        .filter(isJsonRecord)
        .map((block) => stringField(block, "text") ?? "")
        .join(""),
    )
    .filter((text) => text.length > 0);
}

/** A session whose first turn `agy` holds open, as it does while work of its own runs. */
async function startWorld(retryWaitMs?: number): Promise<SteerWorld> {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => END_TURN);
  return await startTurn(agy, {
    firstPrompt,
    canSteerTurns: true,
    replySettleMs: REPLY_SETTLE_MS,
    unsolicitedIdleMs: QUIET_MS,
    ...(retryWaitMs !== undefined && { retryWaitMs }),
  });
}

/** A session at rest in which `agy` then begins a turn of its own. */
async function startOwnTurn(retryWaitMs?: number): Promise<SteerWorld> {
  const world = await startWorld(retryWaitMs);
  world.firstPrompt.resolve(END_TURN);
  await waitUntil(() => resultsOf(world).length === 1);
  // A task of `agy`'s reports back, and `agy` begins on it: the wake opens the turn, as its news alone does not.
  agyWrites(world, [WAKE]);
  await agyStreams(world, "agent_thought_chunk", "The build reported; reading it.");
  return world;
}

interface WaitingToSend extends SteerWorld {
  /** The message's line is saved, so the bridge gives it to `agy`. */
  saveMessage(): void;
}

/**
 * A session whose first message is in but not yet given to `agy`: its line is still being saved, and the person's turn
 * begins once it is. `agy` then holds the prompt open.
 */
async function startWaitingToSend(retryWaitMs: number): Promise<WaitingToSend> {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const agy = createFakeAgy((method) => {
    if (method === "open") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    return firstPrompt.promise;
  });
  const wakeup = createFakeWakeupWatch();
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy,
    wakeupWatch: wakeup.port,
  });
  const saved = Promise.withResolvers<void>();
  const stdin = createLineStream();
  const deps: AcpSessionDeps = {
    ...harness.deps,
    openTranscript: (sessionId: string) => {
      const transcript = harness.deps.openTranscript(sessionId);
      return {
        ...transcript,
        appendLine: async (line: string): Promise<void> => {
          await transcript.appendLine(line);
          await saved.promise;
        },
      };
    },
    canSteerTurns: true,
    replySettleMs: REPLY_SETTLE_MS,
    retryWaitMs,
  };
  const running = runAcpSession(deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Audit src/a.ts" } });
  await waitUntil(() => harness.transcriptLines.some((line) => line.includes("Audit src/a.ts")));
  return { agy, harness, wakeup, stdin, running, firstPrompt, saveMessage: saved.resolve };
}

async function endSession(world: SteerWorld): Promise<void> {
  world.firstPrompt.resolve(END_TURN);
  world.stdin.end();
  await world.running;
}

export {
  ATTEMPT,
  ATTEMPT_STEP,
  agyStreams,
  agyWrites,
  BLOCKED,
  BLOCKED_AND_CUT,
  EMPTY,
  END_TURN,
  endSession,
  framed,
  LONG_RETRY_WAIT_MS,
  MODEL_ERROR,
  messagesOf,
  note,
  OPENING,
  PAST_A_REPLYS_WAITS_MS,
  PAST_THE_LONG_WAIT_MS,
  REPLY_STEP,
  REPLY_THAT_STOOD,
  RETRY_NOTE_STEP,
  replyStep,
  resultsOf,
  SHORT_RETRY_WAIT_MS,
  STOOD,
  startOwnTurn,
  startWaitingToSend,
  startWorld,
  stepsOf,
  TOO_LONG,
  TRIES_AGAIN,
  toolStep,
};
