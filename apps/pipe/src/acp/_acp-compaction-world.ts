import { runAgyDesktop } from "../stream-v2/pipe-agy-desktop.service.ts";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  findControlReply,
  parsedRecord,
  ROSTER_RESULT,
  updateEnvelope,
} from "./_acp-fake.ts";
import { createFakeWakeupWatch, type FakeContextOptions } from "./_acp-fake-stores.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import type { SessionFact } from "./acp-interaction-work.types.ts";

/*
 * A `seatd-pipe --acp` session in a turn `agy` has not answered yet, for the tests of `agy` compacting its own
 * context: `agy` runs and finishes commands, speaks, compacts and ends the turn when the test says so.
 */

const SUMMARY = "# Resuming from a compaction\n\nThe mac suite passed; linux is next.";
const PRE_TOKENS = 510_994;
const CHECKPOINT_STEP = 446;
const COMPACT_AT = 512_000;
const WINDOW = 1_048_576;

interface CompactionWorld {
  readonly agy: FakeAgy;
  readonly harness: ReturnType<typeof createSessionHarness>;
  readonly wakeup: ReturnType<typeof createFakeWakeupWatch>;
  readonly stdin: ReturnType<typeof createLineStream>;
  readonly running: Promise<void>;
  readonly prompt: PromiseWithResolvers<AcpAnswer>;
  /** What the trace was told. */
  readonly told: SessionFact[];
}

function promptsOf(agy: FakeAgy): number {
  return agy.calls.filter((call) => call.method === "session/prompt").length;
}

function resultsOf(harness: CompactionWorld["harness"]): number {
  return harness.emitted.filter((line) => line.type === "result").length;
}

/** `agy` compacts on its own at a point the bridge is told; an agent said never to has none. */
function compactionPointOf(compacts: "on-its-own" | "never"): FakeContextOptions {
  if (compacts === "never") {
    return {};
  }
  return { compactAt: COMPACT_AT };
}

/**
 * A turn the agent has not answered yet. With `contextUsed`, an earlier turn ended first, in which it reported its
 * context held that many tokens.
 */
async function startTurn(
  contextUsed?: number,
  compacts: "on-its-own" | "never" = "on-its-own",
): Promise<CompactionWorld> {
  const prompt = Promise.withResolvers<AcpAnswer>();
  let earlierTurns = 0;
  if (contextUsed !== undefined) {
    earlierTurns = 1;
  }
  const agy = createFakeAgy((method, _params, self) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt" && promptsOf(agy) <= earlierTurns) {
      self.emit(updateEnvelope({ sessionUpdate: "usage_update", used: contextUsed, size: WINDOW }));
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    if (method === "session/prompt") {
      return prompt.promise;
    }
    return { kind: "result", result: {} };
  });
  const wakeup = createFakeWakeupWatch();
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy,
    wakeupWatch: wakeup.port,
    ...compactionPointOf(compacts),
  });
  const stdin = createLineStream();
  const told: SessionFact[] = [];
  const observeInteraction = (fact: SessionFact): void => {
    told.push(fact);
  };
  const running = runAgyDesktop({ ...harness.deps, observeInteraction }, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  if (earlierTurns > 0) {
    stdin.push({ type: "user", uuid: "u-0", message: { role: "user", content: "Where are we?" } });
    await waitUntil(() => resultsOf(harness) === earlierTurns);
  }
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Run the suites" } });
  await waitUntil(() => promptsOf(agy) === earlierTurns + 1);
  return { agy, harness, wakeup, stdin, running, prompt, told };
}

function transcriptRecords(world: CompactionWorld): readonly JsonRecord[] {
  return world.harness.transcriptLines
    .map((line) => parsedRecord(line))
    .filter((line): line is JsonRecord => line !== undefined);
}

/** A line of the transcript, or one shown to Desktop, that answers the tool call. */
function isResultOf(line: JsonRecord, toolCallId: string): boolean {
  return line.type === "user" && JSON.stringify(line.message).includes(`"tool_use_id":"${toolCallId}"`);
}

async function runCommand(world: CompactionWorld, toolCallId: string): Promise<void> {
  world.agy.emit(
    updateEnvelope({ sessionUpdate: "tool_call", toolCallId, title: "run_command", kind: "execute" }),
  );
  await waitUntil(() => JSON.stringify(world.harness.emitted).includes(toolCallId));
}

/** `agy` says the command ended, and its result is in the transcript. */
async function finishCommand(world: CompactionWorld, toolCallId: string): Promise<void> {
  world.agy.emit(
    updateEnvelope({ sessionUpdate: "tool_call_update", toolCallId, status: "completed", rawOutput: "ok" }),
  );
  await waitUntil(() => transcriptRecords(world).some((line) => isResultOf(line, toolCallId)));
}

/** `agy` compacts; `createdAtMs` is when by its clock, and none means just now. */
function compact(world: CompactionWorld, createdAtMs?: number): void {
  world.wakeup.emit({
    kind: "checkpoint",
    stepIndex: CHECKPOINT_STEP,
    summary: SUMMARY,
    isTruncated: false,
    preTokens: PRE_TOKENS,
    createdAtMs,
  });
}

async function say(world: CompactionWorld, text: string): Promise<void> {
  world.agy.emit(updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }));
  await waitUntil(() => JSON.stringify(world.harness.emitted).includes(text));
}

/** `agy` answers the turn's prompt, and the turn ends. */
async function answerTurn(world: CompactionWorld, stopReason = "end_turn"): Promise<void> {
  const before = resultsOf(world.harness);
  world.prompt.resolve({ kind: "result", result: { stopReason } });
  await waitUntil(() => resultsOf(world.harness) > before);
}

/** Another user message once the turn ended, which `agy` answers at once as it answered the turn before. */
async function askAgain(world: CompactionWorld): Promise<void> {
  const before = resultsOf(world.harness);
  world.stdin.push({ type: "user", uuid: "u-2", message: { role: "user", content: "Try again" } });
  await waitUntil(() => resultsOf(world.harness) > before);
}

async function closeSession(world: CompactionWorld): Promise<void> {
  world.stdin.end();
  await world.running;
}

async function endTurn(world: CompactionWorld, stopReason = "end_turn"): Promise<void> {
  await answerTurn(world, stopReason);
  await closeSession(world);
}

export type { CompactionWorld };
export {
  answerTurn,
  askAgain,
  CHECKPOINT_STEP,
  COMPACT_AT,
  closeSession,
  compact,
  endTurn,
  finishCommand,
  isResultOf,
  PRE_TOKENS,
  runCommand,
  say,
  startTurn,
  transcriptRecords,
};
