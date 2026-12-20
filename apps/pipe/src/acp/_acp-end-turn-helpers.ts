import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  findControlReply,
  ROSTER_RESULT,
  updateEnvelope,
} from "./_acp-fake.ts";
import { createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import { promptTextOf } from "./_acp-steer-read-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type {
  AcpAnswer,
  JsonRecord,
  WakeupTranscriptStep,
  WakeupWatcher,
  WakeupWatchPort,
} from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/* Shared frame-inspection helpers for the mid-turn `stop_reason` and settlement regression tests. */

const READ_NOTE =
  "<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-19T17:27:22-06:00.\n</ADDITIONAL_METADATA>";

function assistantTexts(frames: readonly JsonRecord[]): readonly string[] {
  return frames
    .filter((line) => line.type === "assistant" && (line.parent_tool_use_id ?? null) === null)
    .map((line) =>
      arrayField(recordField(line, "message"), "content")
        .filter(isJsonRecord)
        .filter((block) => block.type === "text")
        .map((block) => stringField(block, "text") ?? "")
        .join(""),
    );
}

function assistantStopReasons(frames: readonly JsonRecord[]): readonly (string | undefined)[] {
  return frames
    .filter((line) => line.type === "assistant" && (line.parent_tool_use_id ?? null) === null)
    .map((line) => stringField(recordField(line, "message"), "stop_reason"));
}

function endTurnFrameCount(frames: readonly JsonRecord[]): number {
  return frames.filter((line) => {
    if ((line.parent_tool_use_id ?? null) !== null) {
      return false;
    }
    if (line.type === "assistant") {
      return stringField(recordField(line, "message"), "stop_reason") === "end_turn";
    }
    if (line.type === "stream_event") {
      const event = recordField(line, "event");
      return (
        stringField(event, "type") === "message_delta" &&
        stringField(recordField(event, "delta"), "stop_reason") === "end_turn"
      );
    }
    return false;
  }).length;
}

function replayUuids(frames: readonly JsonRecord[]): readonly (string | undefined)[] {
  return frames
    .filter((line) => line.type === "user" && line.isReplay === true)
    .map((line) => stringField(line, "uuid"));
}

function emitText(agy: FakeAgy, text: string): void {
  agy.emit(updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }));
}

function emitPlanRead(wakeup: ReturnType<typeof createFakeWakeupWatch>, agy: FakeAgy, nth: number): void {
  wakeup.emit({
    kind: "user_input",
    content: `<USER_REQUEST>\n/plan ${promptTextOf(agy, nth)}\n</USER_REQUEST>\n${READ_NOTE}`,
  });
}

function emitPlannerReply(wakeup: { emit(step: WakeupTranscriptStep): void }, content: string): void {
  wakeup.emit({ kind: "planner", thinking: "", content, toolCalls: [], usage: undefined });
}

interface PlanModeSession {
  readonly agy: FakeAgy;
  readonly answers: PromiseWithResolvers<AcpAnswer>[];
  readonly wakeup: ReturnType<typeof createFakeWakeupWatch>;
  readonly harness: ReturnType<typeof createSessionHarness>;
  readonly stdin: ReturnType<typeof createLineStream>;
  readonly running: Promise<void>;
}

async function startPlanModeSession(): Promise<PlanModeSession> {
  const answers: PromiseWithResolvers<AcpAnswer>[] = [];
  const agy = createFakeAgy((method) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method !== "session/prompt") {
      return { kind: "result", result: {} };
    }
    const prompt = Promise.withResolvers<AcpAnswer>();
    answers.push(prompt);
    return prompt.promise;
  });
  const wakeup = createFakeWakeupWatch();
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon", "--permission-mode=plan"],
    agy,
    wakeupWatch: wakeup.port,
  });
  const stdin = createLineStream();
  const running = runAcpSession({ ...harness.deps, canSteerTurns: true }, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined, "init");
  return { agy, answers, wakeup, harness, stdin, running };
}

interface HeldPollWakeup {
  readonly port: WakeupWatchPort;
  emit(step: WakeupTranscriptStep): void;
  readonly pollStarted: Promise<void>;
  releasePoll(): void;
}

function createHeldPollWakeup(): HeldPollWakeup {
  let sink: ((step: WakeupTranscriptStep) => void) | undefined;
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  return {
    emit: (step: WakeupTranscriptStep): void => sink?.(step),
    pollStarted: started.promise,
    releasePoll: (): void => gate.resolve(),
    port: {
      watch: (options: Parameters<WakeupWatchPort["watch"]>[0]): WakeupWatcher => {
        sink = options.onStep;
        return {
          resumeFromEnd: (): Promise<void> => Promise.resolve(),
          pollNow: (): Promise<void> => {
            started.resolve();
            return gate.promise;
          },
          stop: (): void => {
            sink = undefined;
          },
        };
      },
    },
  };
}

const CHECKPOINT_PRE_TOKENS = 420_000;
const CHECKPOINT_FUTURE_MS = 1000;
const QUIET_TICKS = 5;
const MAX_QUIET_TICKS = 500;

async function waitQuiet(harness: ReturnType<typeof createSessionHarness>, agy: FakeAgy): Promise<void> {
  const snapshot = (): string =>
    `${harness.emitted.length}/${harness.transcriptLines.length}/${agy.calls.length}`;
  let last = snapshot();
  let quiet = 0;
  for (let tick = 0; tick < MAX_QUIET_TICKS && quiet < QUIET_TICKS; tick += 1) {
    await Bun.sleep(0);
    const now = snapshot();
    if (now === last) {
      quiet += 1;
    } else {
      quiet = 0;
      last = now;
    }
  }
}

function emitCheckpointStep(
  wakeup: { emit(step: WakeupTranscriptStep): void },
  stepIndex: number,
  summary: string,
): void {
  wakeup.emit({
    kind: "checkpoint",
    stepIndex,
    summary,
    isTruncated: false,
    preTokens: CHECKPOINT_PRE_TOKENS,
    createdAtMs: Date.now() + CHECKPOINT_FUTURE_MS,
  });
}

export type { HeldPollWakeup };
export {
  assistantStopReasons,
  assistantTexts,
  createHeldPollWakeup,
  emitCheckpointStep,
  emitPlannerReply,
  emitPlanRead,
  emitText,
  endTurnFrameCount,
  READ_NOTE,
  replayUuids,
  startPlanModeSession,
  waitQuiet,
};
