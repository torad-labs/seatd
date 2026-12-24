import { controlLine, createLineStream, createSessionHarness, taskRowId } from "./_acp-fake.ts";
import { createFakeAgy, type FakeAgy, ROSTER_RESULT, updateOf } from "./_acp-fake-connection.ts";
import { createFakeSubagentWatch, createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import { UNCONFIRMED_AT_ONCE_MS } from "./_acp-stop-connection-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord, WakeupTranscriptStep } from "./acp.types.ts";
import { arrayField, isJsonRecord, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";
import type { AgyNews } from "./agy-connection.types.ts";

/*
 * The scene of the subagent binding tests: subagents `agy` spawned in a turn it still holds, each answered without a
 * conversation, and the ways `agy` then tells of one (on its stream, in the parent's transcript, in a report).
 */

const SUB_A = "78f13b4c-28da-4c74-94c4-483b1a7c501c";
const SUB_B = "89a24c5d-39eb-4d85-a5d5-594c2b8d612d";
const SUB_C = "9ab35d6e-4afc-4e96-b6e6-6a5d3c9e723e";
/** The scene's connection by its own name, as a real one always has: an acknowledgement is read for a connection. */
const GENERATION = "00000000000000000000000000000000.1";

function subagentCall(toolCallId: string): AgyNews {
  return updateOf({
    sessionUpdate: "tool_call",
    toolCallId,
    name: "invoke_subagent",
    title: "Reviewer",
    kind: "other",
    rawInput: wireObject([
      ["Prompt", "Audit the diff"],
      ["Role", "Reviewer"],
      ["TypeName", "research"],
    ]),
  });
}

/** `agy` answers a spawn without naming its conversation, as it does on a resumed session. */
function unnamedAnswer(toolCallId: string): AgyNews {
  return updateOf({ sessionUpdate: "tool_call_update", toolCallId, status: "completed", content: [] });
}

/** `agy` names the conversation of a spawn in an update of that spawn's own call. */
function namedByDriver(toolCallId: string, conversationId: string): AgyNews {
  return updateOf({
    sessionUpdate: "tool_call_update",
    toolCallId,
    status: "in_progress",
    rawOutput: { conversationId },
  });
}

/**
 * `agy`'s acknowledgement of a spawn in the parent's transcript: the conversation, at the step of that transcript it
 * is written at, and no call id. The transcript is read forward, so a scene's steps are given in rising order; one
 * given with no step is a record that carried none.
 */
function acknowledged(conversationId: string, stepIndex: number | undefined): WakeupTranscriptStep {
  return {
    kind: "tool_result",
    status: "DONE",
    content: `Created At: 2026-12-11T14:47:56-06:00\nCompleted At: 2026-12-11T14:47:59-06:00\nCreated the following subagent:\n{"conversationId":"${conversationId}"}`,
    backgroundTaskId: undefined,
    backgroundDescription: undefined,
    subagentConversationId: conversationId,
    ...(stepIndex !== undefined && { stepIndex }),
  };
}

function reported(
  sender: string,
  summary: string,
  status: "completed" | "failed" = "completed",
): WakeupTranscriptStep {
  return { kind: "wakeup_message", sender, taskId: undefined, status, summary };
}

interface SceneOptions {
  readonly isResumed: boolean;
  readonly spawns: readonly string[];
  /** False for a connection that gives itself no name, which no real one does: nothing can be read for it. */
  readonly isNamed?: boolean;
}

interface SceneQueries {
  cancels(): readonly unknown[];
  endsOf(toolCallId: string): readonly JsonRecord[];
  isRunning(toolCallId: string): boolean;
}

interface Scene extends SceneQueries {
  readonly agy: FakeAgy;
  readonly wake: ReturnType<typeof createFakeWakeupWatch>;
  readonly watch: ReturnType<typeof createFakeSubagentWatch>;
  readonly emitted: readonly JsonRecord[];
  /** What the bridge told its log. */
  readonly logs: readonly string[];
  readonly input: ReturnType<typeof createLineStream>;
  readonly turnGate: PromiseWithResolvers<AgentAnswer>;
  /** `agy` spawns one more subagent, and answers the spawn without naming its conversation. */
  spawn(toolCallId: string): Promise<void>;
  stop(requestId: string, toolCallId: string): void;
  end(): Promise<void>;
}

function agyHolding(options: SceneOptions, turnGate: PromiseWithResolvers<AgentAnswer>): FakeAgy {
  let openMethod = "open";
  if (options.isResumed) {
    openMethod = "reopen";
  }
  return createFakeAgy((method, _params, self) => {
    if (method === openMethod) {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "prompt") {
      for (const toolCallId of options.spawns) {
        self.emit(subagentCall(toolCallId));
        self.emit(unnamedAnswer(toolCallId));
      }
      return turnGate.promise;
    }
    return { kind: "result", result: {} };
  });
}

function harnessOf(
  options: SceneOptions,
  edges: {
    readonly agy: FakeAgy;
    readonly watch: ReturnType<typeof createFakeSubagentWatch>;
    readonly wake: ReturnType<typeof createFakeWakeupWatch>;
  },
): ReturnType<typeof createSessionHarness> {
  let argv: readonly string[] = [];
  if (options.isResumed) {
    argv = ["--resume=claude-session-1"];
  }
  let { agy } = edges;
  if (options.isNamed !== false) {
    agy = { ...agy, connection: { ...agy.connection, generation: GENERATION } };
  }
  return createSessionHarness({
    argv,
    agy,
    subagentWatch: edges.watch.port,
    wakeupWatch: edges.wake.port,
    ...(options.isResumed && {
      initialMappings: new Map([
        [
          "claude-session-1",
          { agySessionId: "agy-resumed-1", lastSyncedUuid: null, hasPinnedServers: false },
        ],
      ]),
    }),
  });
}

function queriesOf(agy: FakeAgy, emitted: readonly JsonRecord[]): SceneQueries {
  return {
    cancels: (): readonly unknown[] =>
      agy.calls.filter((call) => call.method === "stopSubagent").map((call) => call.params.sessionId),
    endsOf: (toolCallId: string): readonly JsonRecord[] =>
      emitted.filter((line) => line.subtype === "task_notification" && line.tool_use_id === toolCallId),
    isRunning: (toolCallId: string): boolean => {
      const last = emitted.findLast((line) => line.subtype === "background_tasks_changed");
      const rows = arrayField(last, "tasks").filter(isJsonRecord);
      return rows.some((task) => task.task_id === taskRowId(emitted, toolCallId));
    },
  };
}

/** Subagents `agy` spawned in a turn it still holds, each answered without a conversation. */
async function openScene(options: SceneOptions): Promise<Scene> {
  const wake = createFakeWakeupWatch();
  const watch = createFakeSubagentWatch();
  const turnGate = Promise.withResolvers<AgentAnswer>();
  const agy = agyHolding(options, turnGate);
  const harness = harnessOf(options, { agy, watch, wake });
  const logs: string[] = [];
  const log = (line: string): void => {
    logs.push(line);
  };
  const { emitted } = harness;
  const input = createLineStream();
  // A stop whose cancel was sent waits no time to speak of for an end `agy` is not going to tell here.
  const running = runAcpSession(
    { ...harness.deps, stopConfirmMs: UNCONFIRMED_AT_ONCE_MS, log },
    input.iterable,
  );
  const started = (): number => emitted.filter((line) => line.subtype === "task_started").length;
  input.push(controlLine("init-1", { subtype: "initialize" }));
  input.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Spawn them" } });
  await waitUntil(() => started() === options.spawns.length);
  return {
    agy,
    wake,
    watch,
    emitted,
    logs,
    input,
    turnGate,
    ...queriesOf(agy, emitted),
    spawn: async (toolCallId: string): Promise<void> => {
      const before = started();
      agy.emit(subagentCall(toolCallId));
      agy.emit(unnamedAnswer(toolCallId));
      await waitUntil(() => started() === before + 1);
    },
    stop: (requestId: string, toolCallId: string): void =>
      input.push(
        controlLine(requestId, {
          subtype: "stop_task",
          ...wireObject([["task_id", taskRowId(emitted, toolCallId)]]),
        }),
      ),
    end: async (): Promise<void> => {
      turnGate.resolve({ kind: "result", result: { stopReason: "end_turn" } });
      input.end();
      await running;
    },
  };
}

function emitManageSubagents(
  agy: FakeAgy,
  options: {
    readonly toolCallId: string;
    readonly action: "kill" | "kill_all";
    readonly ids?: readonly string[] | undefined;
    readonly status: "completed" | "failed";
  },
): void {
  agy.emit(
    updateOf({
      sessionUpdate: "tool_call",
      toolCallId: options.toolCallId,
      name: "manage_subagents",
      rawInput: wireObject([
        ["Action", options.action],
        ["ConversationIds", options.ids],
      ]),
    }),
  );
  agy.emit(
    updateOf({
      sessionUpdate: "tool_call_update",
      toolCallId: options.toolCallId,
      status: options.status,
    }),
  );
}

async function settled(scene: Scene, toolCallId: string): Promise<void> {
  await waitUntil(() =>
    scene.emitted.some((line) => JSON.stringify(line).includes(`"tool_use_id":"${toolCallId}"`)),
  );
}

export {
  acknowledged,
  emitManageSubagents,
  GENERATION,
  namedByDriver,
  openScene,
  reported,
  SUB_A,
  SUB_B,
  SUB_C,
  settled,
};
