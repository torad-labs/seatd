import type { ManualPipeTimer } from "../pipe/_manual-pipe-timer.ts";
import { runAgyDesktop } from "../stream-v2/pipe-agy-desktop.service.ts";
import {
  controlLine,
  createLineStream,
  createSessionHarness,
  findControlReply,
  parsedRecord,
} from "./_acp-fake.ts";
import { createFakeAgy, type FakeAgy, ROSTER_RESULT, updateOf } from "./_acp-fake-connection.ts";
import { createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import { waitUntil } from "./_acp-wait.ts";
import type {
  AgentAnswer,
  JsonRecord,
  SubagentWatchPort,
  TurnUsage,
  WakeupTranscriptStep,
} from "./acp.types.ts";
import { arrayField, isJsonRecord, stringField } from "./acp-json.policy.ts";

/*
 * The scene the steering and turn-end tests share: an `agy` whose first turn stays open, a Desktop turn
 * started on it, and what the tests read back (the prompts `agy` got, the transcript, the frames Desktop was shown).
 */

const BACKGROUND_TASK = "agy-sess-1/task-160";
const SETTLE_MS = 5;
const UNSTEERED_WAIT_MS = 20;
const PEER_ORIGIN: JsonRecord = { kind: "peer", from: "builder" };
const READ_NOTE =
  "<ADDITIONAL_METADATA>\nThe current local time is: 2026-11-27T10:15:01-06:00.\n</ADDITIONAL_METADATA>";

interface SteerWorld {
  readonly agy: FakeAgy;
  readonly harness: ReturnType<typeof createSessionHarness>;
  readonly wakeup: ReturnType<typeof createFakeWakeupWatch>;
  readonly stdin: ReturnType<typeof createLineStream>;
  readonly running: Promise<void>;
  readonly firstPrompt: PromiseWithResolvers<AgentAnswer>;
  /** The clock the turn's waits run on, when the test moves it; the system's when none. */
  readonly turnTimer?: ManualPipeTimer;
}

function promptCalls(agy: FakeAgy): readonly JsonRecord[] {
  return agy.calls.filter((call) => call.method === "prompt").map((call) => call.params);
}

/**
 * The step `agy` writes when it reads the `nth` prompt it was given: the prompt's text blocks, joined with nothing
 * between them, inside its request marks, and then its own note, which holds the time. A real one's shape.
 */
function readStepOf(agy: FakeAgy, nth: number): WakeupTranscriptStep {
  const body = arrayField(promptCalls(agy)[nth - 1], "prompt")
    .filter(isJsonRecord)
    .filter((block) => block.type === "text")
    .map((block) => stringField(block, "text") ?? "")
    .join("");
  return {
    kind: "user_input",
    content: `<USER_REQUEST>\n${body}\n</USER_REQUEST>\n${READ_NOTE}`,
  };
}

/** `agy`'s transcript shows it read the `nth` prompt it was given, and the bridge has seen the step. */
function agyReads(world: SteerWorld, nth: number): void {
  world.wakeup.emit(readStepOf(world.agy, nth));
}

/**
 * An `agy` whose first turn ends as `firstPrompt` says, and each later one as `later` does, named by the number of the
 * prompt that began it. A prompt given while a turn runs joins it, and is answered with it.
 */
function createSteerableAgy(
  firstPrompt: PromiseWithResolvers<AgentAnswer>,
  later: (index: number) => Promise<AgentAnswer> | AgentAnswer,
): FakeAgy {
  let prompts = 0;
  let turn: Promise<AgentAnswer> | undefined;
  const begin = (answer: Promise<AgentAnswer> | AgentAnswer): Promise<AgentAnswer> => {
    const begun = Promise.resolve(answer).finally(() => {
      turn = undefined;
    });
    turn = begun;
    return begun;
  };
  return createFakeAgy((method, _params, self) => {
    if (method === "open") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method !== "prompt") {
      return { kind: "result", result: {} };
    }
    prompts += 1;
    if (turn !== undefined) {
      return turn;
    }
    if (prompts > 1) {
      return begin(later(prompts));
    }
    self.emit(
      updateOf({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Suite started." },
      }),
    );
    return begin(firstPrompt.promise);
  });
}

async function startTurn(
  agy: FakeAgy,
  options: {
    readonly firstPrompt: PromiseWithResolvers<AgentAnswer>;
    readonly canSteerTurns: boolean;
    log?(message: string): void;
    readonly subagentWatch?: SubagentWatchPort;
    readonly agyUsage?: TurnUsage;
    readonly unsolicitedIdleMs?: number;
    readonly replySettleMs?: number;
    readonly retryWaitMs?: number;
    readonly readSettleMs?: number;
    readonly turnTimer?: ManualPipeTimer;
    /** False when the first prompt's read is not shown: the test shows it later, or the bridge sees no reads. */
    readonly canSeeReads?: boolean;
  },
): Promise<SteerWorld> {
  const wakeup = createFakeWakeupWatch();
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy,
    wakeupWatch: wakeup.port,
    ...(options.subagentWatch !== undefined && { subagentWatch: options.subagentWatch }),
    ...(options.agyUsage !== undefined && { agyUsage: options.agyUsage }),
    ...(options.unsolicitedIdleMs !== undefined && { unsolicitedIdleMs: options.unsolicitedIdleMs }),
    ...(options.readSettleMs !== undefined && { readSettleMs: options.readSettleMs }),
  });
  const stdin = createLineStream();
  const deps = {
    ...harness.deps,
    canSteerTurns: options.canSteerTurns,
    ...(options.log !== undefined && { log: options.log }),
    ...(options.replySettleMs !== undefined && { replySettleMs: options.replySettleMs }),
    ...(options.retryWaitMs !== undefined && { retryWaitMs: options.retryWaitMs }),
    ...(options.turnTimer !== undefined && { turnTimer: options.turnTimer }),
  };
  const running = runAgyDesktop(deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Run the mac suite" } });
  await waitUntil(() => harness.emitted.some((line) => JSON.stringify(line).includes("Suite started.")));
  if (options.canSeeReads !== false) {
    // agy has read the prompt: its transcript shows the turn's USER_INPUT step.
    wakeup.emit(readStepOf(agy, 1));
  }
  const { firstPrompt, turnTimer } = options;
  return { agy, harness, wakeup, stdin, running, firstPrompt, ...(turnTimer !== undefined && { turnTimer }) };
}

/** `agy`'s transcript says the suite now runs in the background. */
function sendSuiteToBackground(world: SteerWorld): void {
  world.wakeup.emit({
    kind: "tool_result",
    status: "RUNNING",
    content: `Tool is running as a background task with task id: ${BACKGROUND_TASK}`,
    backgroundTaskId: BACKGROUND_TASK,
    backgroundDescription: "mac suite",
  });
}

/** The suite goes to the background and `agy` gives its reply, a step with no tool calls, while it runs. */
function backgroundTheSuite(world: SteerWorld): void {
  sendSuiteToBackground(world);
  world.wakeup.emit({
    kind: "planner",
    thinking: "",
    content: "Waiting for the mac suite.",
    toolCalls: [],
    usage: undefined,
  });
}

function wasDrawn(world: SteerWorld, text: string): boolean {
  return JSON.stringify(world.harness.emitted).includes(text);
}

/** `agy` streams its reply, then writes the step to its transcript (85 to 230 ms later in the probe). */
async function emitReply(world: SteerWorld, text: string): Promise<void> {
  world.agy.emit(updateOf({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }));
  await waitUntil(() => wasDrawn(world, text));
  world.wakeup.emit({ kind: "planner", thinking: "", content: text, toolCalls: [], usage: undefined });
}

function queueFollowUp(world: SteerWorld): void {
  world.stdin.push({
    type: "user",
    uuid: "u-2",
    origin: PEER_ORIGIN,
    message: { role: "user", content: [{ type: "text", text: "Also check linux" }] },
  });
}

function countOf(lines: readonly JsonRecord[], predicate: (line: JsonRecord) => boolean): number {
  return lines.filter(predicate).length;
}

function transcriptRecords(world: SteerWorld): readonly JsonRecord[] {
  return world.harness.transcriptLines
    .map((line) => parsedRecord(line))
    .filter((line): line is JsonRecord => line !== undefined);
}

function sessionStates(world: SteerWorld): readonly (string | undefined)[] {
  return world.harness.emitted
    .filter((line) => line.type === "system" && line.subtype === "session_state_changed")
    .map((line) => stringField(line, "state"));
}

function isReplayOf(uuid: string): (line: JsonRecord) => boolean {
  return (line: JsonRecord): boolean => line.type === "user" && line.isReplay === true && line.uuid === uuid;
}

export type { SteerWorld };
export {
  agyReads,
  BACKGROUND_TASK,
  backgroundTheSuite,
  countOf,
  createSteerableAgy,
  emitReply,
  isReplayOf,
  PEER_ORIGIN,
  promptCalls,
  queueFollowUp,
  readStepOf,
  SETTLE_MS,
  sendSuiteToBackground,
  sessionStates,
  startTurn,
  transcriptRecords,
  UNSTEERED_WAIT_MS,
  wasDrawn,
};
