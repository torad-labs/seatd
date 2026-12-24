import { controlLine, createLineStream, createSessionHarness } from "./_acp-fake.ts";
import { createFakeAgy, ROSTER_RESULT, updateOf } from "./_acp-fake-connection.ts";
import { createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord, WakeupTranscriptStep } from "./acp.types.ts";
import { arrayField, isJsonRecord, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";
import { parseWakeupStepsFromChunk } from "./acp-wakeup.policy.ts";
import type { AgyNews } from "./agy-connection.types.ts";

/*
 * The scene of the task report tests: two commands with the same words left running in the background, the
 * `[Message]` lines `agy` then writes, and what Desktop and the log were told of them.
 */

const TASK_A = "agy-sess-1/task-11";
const TASK_B = "agy-sess-1/task-12";
const TASK_LATE = "agy-sess-1/task-13";
const UNKNOWN_TASK = "agy-sess-1/task-99";
const STRANGER = "6f0d7d3e-52a6-4f0b-9d4b-2b8f6f1c9a10";
const COMMAND = "sleep 300";
const FIRST_STEP = 40;
const NOTED =
  /^seatd-pipe: an agy message changed no task \(request=step-\d+ generation=unknown kind=(?<kind>\S+) result=(?<result>\S+)\)$/u;

/** One `[Message]` of `agy`'s: who sent it, if it says, and what it says. */
type Line = readonly [sender: string | undefined, content: string];

/** The step the transcript watcher reads from one `[Message]` line of `agy`'s. */
function messageStep(stepIndex: number, line: Line): WakeupTranscriptStep {
  const [sender, content] = line;
  let header = "[Message] timestamp=2026-12-14T10:00:00Z";
  if (sender !== undefined) {
    header += ` sender=${sender}`;
  }
  const record = wireObject([
    ["type", "SYSTEM_MESSAGE"],
    ["step_index", stepIndex],
    ["content", `${header} priority=MESSAGE_PRIORITY_HIGH content=${content}`],
  ]);
  const [step] = parseWakeupStepsFromChunk(JSON.stringify(record));
  if (step === undefined) {
    throw new Error("the line is not a [Message]");
  }
  return step;
}

/** The step the transcript watcher reads when `agy` says a call went on as a task of this name and description. */
function beganStep(
  stepIndex: number,
  task: { readonly name: string; readonly description: string },
): WakeupTranscriptStep {
  const record = wireObject([
    ["type", "GENERIC"],
    ["source", "MODEL"],
    ["status", "RUNNING"],
    ["step_index", stepIndex],
    [
      "content",
      [
        "Created At: 2026-12-14T10:00:00Z",
        `Tool is running as a background task with task id: ${task.name}`,
        `Task Description: ${task.description}`,
        "Task logs are available at: task.log",
      ].join("\n"),
    ],
  ]);
  const [step] = parseWakeupStepsFromChunk(JSON.stringify(record));
  if (step === undefined) {
    throw new Error("the record is not a tool result");
  }
  return step;
}

function backgroundedCommand(toolCallId: string, taskId: string): readonly AgyNews[] {
  return [
    updateOf({
      sessionUpdate: "tool_call",
      toolCallId,
      name: "run_command",
      title: COMMAND,
      kind: "execute",
      rawInput: wireObject([["CommandLine", COMMAND]]),
    }),
    updateOf({
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: "completed",
      rawOutput: `Tool is running as a background task with task id: ${taskId}\nTask Description: ${COMMAND}`,
    }),
  ];
}

interface Scene {
  readonly emitted: readonly JsonRecord[];
  readonly logs: readonly string[];
  readonly wake: ReturnType<typeof createFakeWakeupWatch>;
  /** Begins a second turn that `agy` holds open, so its transcript is read as a running turn's. */
  holdTurn(): Promise<void>;
  end(): Promise<void>;
}

/** Two commands of the same words left running in the background, the turn that began them over. */
async function twoAlikeTasks(): Promise<Scene> {
  const held = Promise.withResolvers<AgentAnswer>();
  let prompts = 0;
  const agy = createFakeAgy(async (method, _params, self) => {
    if (method === "open") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method !== "prompt") {
      return { kind: "result", result: {} };
    }
    prompts += 1;
    if (prompts > 1) {
      return await held.promise;
    }
    for (const update of [
      ...backgroundedCommand("call-a", TASK_A),
      ...backgroundedCommand("call-b", TASK_B),
    ]) {
      self.emit(update);
    }
    await Promise.resolve();
    return { kind: "result", result: { stopReason: "end_turn" } };
  });
  const wake = createFakeWakeupWatch();
  const harness = createSessionHarness({ argv: [], agy, wakeupWatch: wake.port });
  const logs: string[] = [];
  const deps = {
    ...harness.deps,
    log: (line: string): void => {
      logs.push(line);
    },
  };
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Run both" } });
  await waitUntil(() => harness.emitted.some((line) => line.type === "result"));
  return {
    emitted: harness.emitted,
    logs,
    wake,
    holdTurn: async (): Promise<void> => {
      stdin.push({ type: "user", uuid: "u-2", message: { role: "user", content: "Keep going" } });
      await waitUntil(() => prompts > 1);
    },
    end: async (): Promise<void> => {
      held.resolve({ kind: "result", result: { stopReason: "end_turn" } });
      stdin.end();
      await running;
    },
  };
}

function taskFrames(emitted: readonly JsonRecord[], subtype: string, taskId: string): readonly JsonRecord[] {
  return emitted.filter((line) => line.subtype === subtype && line.tool_use_id === taskId);
}

function endsOf(emitted: readonly JsonRecord[], taskId: string): readonly unknown[] {
  return taskFrames(emitted, "task_notification", taskId).map((line) => line.status);
}

/** The rows Desktop was last told are running in the background. */
function runningRows(emitted: readonly JsonRecord[]): readonly unknown[] {
  const last = emitted.findLast((line) => line.subtype === "background_tasks_changed");
  return arrayField(last, "tasks")
    .filter(isJsonRecord)
    .map((task) => task.task_id);
}

/** What the log holds of the messages that changed no task, and nothing else of them. */
function loggedOf(logs: readonly string[]): readonly string[] {
  return logs.map((line) => {
    const groups = NOTED.exec(line)?.groups;
    return `${groups?.kind} ${groups?.result}`;
  });
}

export {
  beganStep,
  COMMAND,
  endsOf,
  FIRST_STEP,
  type Line,
  loggedOf,
  messageStep,
  runningRows,
  STRANGER,
  TASK_A,
  TASK_B,
  TASK_LATE,
  taskFrames,
  twoAlikeTasks,
  UNKNOWN_TASK,
};
