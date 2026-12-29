import { agyAtWork } from "./_acp-driver-tells.ts";
import { controlLine, createLineStream, createSessionHarness, type SessionHarness } from "./_acp-fake.ts";
import { createFakeAgy, type FakeAgy, ROSTER_RESULT, updateOf } from "./_acp-fake-connection.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord, WakeupTranscriptStep, WakeupWatcher, WakeupWatchPort } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * The between-turns `agy` backgrounding world: a scripted `agy` whose `run_command` becomes a background task, a
 * between-turn transcript the session watches, and the scenario runners the label tests drive.
 */

const WAKEUP_INPUT = 2400;
const WAKEUP_CACHE_READ = 38_000;
const WAKEUP_OUTPUT = 220;
const MERGE_STEP = 1240;

interface FakeWakeupController {
  readonly port: WakeupWatchPort;
  isPaused(): boolean;
  /** One entry for each look the session asked for. */
  readonly polls: number[];
  /** Tells the session of `step`; only a wakeup message is told while the watch is paused. */
  emit(step: WakeupTranscriptStep): void;
}

function createFakeWakeupPort(): FakeWakeupController {
  let paused = true;
  const polls: number[] = [];
  let sink: ((step: WakeupTranscriptStep) => void) | undefined;
  return {
    isPaused: (): boolean => paused,
    polls,
    emit: (step: WakeupTranscriptStep): void => {
      if (!paused || step.kind === "wakeup_message") {
        sink?.(step);
      }
    },
    port: {
      watch: (options: Parameters<WakeupWatchPort["watch"]>[0]): WakeupWatcher => {
        sink = options.onStep;
        return {
          resumeFromEnd: (): Promise<void> => {
            paused = false;
            return Promise.resolve();
          },
          pollNow: (): Promise<void> => {
            polls.push(1);
            return Promise.resolve();
          },
          stop: (): void => {
            paused = true;
            sink = undefined;
          },
        };
      },
    },
  };
}

function createBackgroundingAgy(): FakeAgy {
  const rawInput = wireObject([
    ["CommandLine", "git push origin dev"],
    ["toolSummary", "Pushing dev to origin"],
  ]);
  return createFakeAgy(async (method, _params, self) => {
    if (method === "open") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "prompt") {
      self.emit(
        updateOf({
          sessionUpdate: "tool_call",
          toolCallId: "push-call",
          name: "run_command",
          title: "Push dev",
          kind: "execute",
          rawInput,
        }),
      );
      self.emit(
        updateOf({
          sessionUpdate: "tool_call_update",
          toolCallId: "push-call",
          status: "completed",
          rawOutput:
            "Tool is running as a background task with task id: agy-sess-1/task-1235\nTask Description: git push origin dev",
        }),
      );
      self.emit(
        updateOf({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Waiting on the Mac check." },
        }),
      );
      await Promise.resolve();
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
}

/** `agy` is told its push ended, merges the pull request and says so, on its own. */
async function mergeOnWakeup(
  wakeup: FakeWakeupController,
  works: ReturnType<typeof agyAtWork>,
): Promise<void> {
  wakeup.emit({
    kind: "wakeup_message",
    sender: "agy-sess-1/task-1235",
    taskId: undefined,
    status: "running",
    summary: "Background command is still running after 600s: git push origin dev",
  });
  wakeup.emit({
    kind: "wakeup_message",
    sender: "agy-sess-1/task-1235",
    taskId: "agy-sess-1/task-1235",
    status: "completed",
    summary: "Command exited with code 0.",
  });
  await works(
    {
      kind: "planner",
      stepIndex: MERGE_STEP,
      thinking: "Mac check passed, merging now.",
      content: "",
      toolCalls: [{ name: "run_command", input: wireObject([["CommandLine", "gh pr merge 75 --merge"]]) }],
      usage: {
        inputTokens: WAKEUP_INPUT,
        cacheReadInputTokens: WAKEUP_CACHE_READ,
        cacheCreationInputTokens: 0,
        outputTokens: WAKEUP_OUTPUT,
      },
    },
    {
      kind: "tool_result",
      stepIndex: MERGE_STEP + 1,
      status: "DONE",
      content: "Merged pull request #75",
      backgroundTaskId: undefined,
      backgroundDescription: undefined,
    },
    {
      kind: "planner",
      stepIndex: MERGE_STEP + 2,
      thinking: "",
      content: "PR #75 is merged to main.",
      toolCalls: [],
      usage: undefined,
    },
  );
}

async function runTranscriptWakeupScenario(): Promise<{
  readonly harness: SessionHarness;
  readonly resultsAfterStray: number;
}> {
  const wakeup = createFakeWakeupPort();
  const agy = createBackgroundingAgy();
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy,
    wakeupWatch: wakeup.port,
  });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Push and merge" } });
  await waitUntil(() => harness.emitted.some((line) => line.type === "result") && !wakeup.isPaused());
  wakeup.emit({
    kind: "planner",
    thinking: "",
    content: "Waiting on the Mac check.",
    toolCalls: [],
    usage: undefined,
  });
  const resultsAfterStray = harness.emitted.filter((line) => line.type === "result").length;
  await mergeOnWakeup(wakeup, agyAtWork({ agy, wakeup }, "session"));
  stdin.end();
  await running;
  return { harness, resultsAfterStray };
}

function taskEventsOf(emitted: readonly JsonRecord[], taskId: string): readonly JsonRecord[] {
  return emitted.filter(
    (line) =>
      line.type === "system" &&
      line.task_id === taskId &&
      (line.subtype === "task_started" ||
        line.subtype === "task_progress" ||
        line.subtype === "task_notification"),
  );
}

export type { FakeWakeupController };
export { createBackgroundingAgy, createFakeWakeupPort, runTranscriptWakeupScenario, taskEventsOf };
