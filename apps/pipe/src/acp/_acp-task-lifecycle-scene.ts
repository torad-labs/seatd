import { type SceneWitness, sceneWitness } from "./_acp-task-lifecycle-witness.ts";
import type { JsonRecord, TurnEnd } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import type { CommandStopTarget } from "./acp-session-deps.types.ts";
import type { LaunchBindings } from "./acp-task-lifecycle.types.ts";
import { createTurnDrawer, type TurnDrawer } from "./acp-turn.service.ts";

/*
 * A turn drawer on its own, for the tests of what Desktop is shown of an invocation
 * (`acp-task-lifecycle.service.test.ts`, `acp-task-release.service.test.ts`): what `agy` says is given to it as
 * updates, and what Desktop is told is read from the frames it writes. The connection's launch witness is a real
 * folder, written as the hook writes it and read through the connection's own bindings
 * (`_acp-task-lifecycle-witness.ts`), and a launch is watched by the connection's real watch over that folder and the
 * host's own process reads. No shell runs in this scene, so no launch of it is one the watch can verify, and it
 * watches none: what a watch does when a command's processes are seen gone is tested over real shells
 * (`acp-task-unconfirmed.service.integration.test.ts`).
 */

const CLOCK = 1_700_000_000_000;
const CONVERSATION = "conv-1";
/** A command that runs on after its call is answered. */
const SLEEP = "sleep 300";
/** The steps of `agy`'s conversation the tests' calls are made at: each names the task its call leaves. */
const STEP_A = 4;
const STEP_B = 5;
const STEP_C = 7;
const STEP_D = 8;
const STEP_LATER = 9;
/** A call id the tests have `agy` use more than once. */
const REUSED = "call-x";
/** The number the scene's connection has among its process's connections, unless a test gives another. */
const GENERATION = "00000000000000000000000000000000.1";

/** A turn that ended by itself, and one Desktop interrupted. */
const TURN_END: TurnEnd = {
  stopReason: "end_turn",
  error: undefined,
  durationMs: 1,
  usage: { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 },
  model: "gem",
  window: 1,
};
const TURN_CANCELLED: TurnEnd = { ...TURN_END, stopReason: "cancelled" };

interface Scene {
  readonly drawer: TurnDrawer;
  readonly frames: JsonRecord[];
  readonly logs: string[];
  /** The connection's launch witness; none for a connection that has none. */
  readonly witness: SceneWitness | undefined;
}

interface SceneOptions {
  /** False for a connection with no launch witness: it records no name and watches no launch. */
  readonly isWitnessed?: boolean;
  /**
   * The bindings of a witness of the test's own, which the connection reads instead of the scene's: the scene then
   * makes none, and watches no launch.
   */
  readonly bindings?: LaunchBindings;
  /** The connection's number; none for a connection that gives none. */
  readonly generation?: string | undefined;
  /** How long `agy` is left to report a command seen gone before its row ends; no wait unless given. */
  readonly stopSettleMs?: number;
}

function sceneOf(options: SceneOptions = {}): Scene {
  const frames: JsonRecord[] = [];
  const logs: string[] = [];
  let generation: string | undefined = GENERATION;
  if ("generation" in options) {
    ({ generation } = options);
  }
  const log = (line: string): void => {
    logs.push(line);
  };
  let witness: SceneWitness | undefined;
  if (options.isWitnessed !== false && options.bindings === undefined) {
    witness = sceneWitness(CONVERSATION, log);
  }
  let ids = 0;
  const uuid = (): string => {
    ids += 1;
    return `id-${ids}`;
  };
  const drawer = createTurnDrawer({
    owner: { sessionId: "s-1", cwd: "/repo", version: "2.1.0", entrypoint: "claude-desktop" },
    parentSessionId: CONVERSATION,
    now: () => CLOCK,
    uuid,
    newTaskRowId: () => `row-${uuid()}`,
    writeLine: (line: JsonRecord): void => {
      frames.push(line);
    },
    log,
    transcript: { readExisting: () => Promise.resolve(undefined), appendLine: () => Promise.resolve() },
    generation,
    // No wait is left for `agy`'s own report once a launch is seen gone, unless a test says which came first.
    stopSettleMs: options.stopSettleMs ?? 0,
    ...(witness !== undefined && {
      launchBindings: witness.bindings,
      watchLaunch: (target: CommandStopTarget): Promise<boolean> | undefined => witness.watch(target),
    }),
    ...(options.bindings !== undefined && { launchBindings: options.bindings }),
  });
  drawer.beginTurn({ model: "gem", isSilent: false });
  return { drawer, frames, logs, witness };
}

/** The name `agy` gives the task it leaves of the call made at `step`. */
function taskName(step: number): string {
  return `${CONVERSATION}/task-${step}`;
}

/** `agy`'s words for a call it left running as a task. */
function leftRunningText(step: number, command: string): string {
  return `Tool is running as a background task with task id: ${taskName(step)}\nTask Description: ${command}`;
}

/** `agy` begins a command; its hook was asked first, so the witness has the call under the task's name. */
function beginCommand(
  scene: Scene,
  call: {
    readonly id: string;
    readonly step: number;
    readonly command: string;
    /** False for a call the hook recorded no launch for. */
    readonly isAnnounced?: boolean;
  },
): void {
  if (call.isAnnounced !== false) {
    scene.witness?.announce({ names: [call.id, taskName(call.step)], step: call.step });
  }
  scene.drawer.onUpdate(
    {
      sessionUpdate: "tool_call",
      toolCallId: call.id,
      name: "run_command",
      title: call.command,
      kind: "execute",
      rawInput: wireObject([["CommandLine", call.command]]),
    },
    "driver",
  );
}

/** `agy` begins a use of the id `REUSED` whose hook has recorded nothing yet. */
function begun(scene: Scene, step: number): void {
  beginCommand(scene, { id: REUSED, step, command: SLEEP, isAnnounced: false });
}

/** `agy` begins a call of the tool `name`, which is no command. */
function beginTool(
  scene: Scene,
  call: { readonly id: string; readonly name: string; readonly rawInput?: JsonRecord },
): void {
  scene.drawer.onUpdate(
    {
      sessionUpdate: "tool_call",
      toolCallId: call.id,
      name: call.name,
      title: call.name,
      kind: "other",
      rawInput: call.rawInput ?? {},
    },
    "driver",
  );
}

/** `agy` answers a call on its stream. */
function answerCall(
  scene: Scene,
  result: {
    readonly id: string;
    readonly text: string;
    readonly status?: "completed" | "failed" | "cancelled";
  },
): void {
  scene.drawer.onUpdate(
    {
      sessionUpdate: "tool_call_update",
      toolCallId: result.id,
      status: result.status ?? "completed",
      content: [{ type: "content", content: { type: "text", text: result.text } }],
    },
    "driver",
  );
}

/** `agy`'s transcript tells of a task, which the caller ties to the call `origin` when it gives one. */
function tellTask(
  scene: Scene,
  task: { readonly step: number; readonly origin?: string; readonly description?: string },
): void {
  scene.drawer.registerExternalTask({
    taskId: taskName(task.step),
    description: task.description ?? SLEEP,
    ...(task.origin !== undefined && { originToolUseId: task.origin }),
  });
}

/** The bridge draws, from `agy`'s transcript, the result that says the call `id` left the task of `step` running. */
function drawTranscriptResult(scene: Scene, result: { readonly id: string; readonly step: number }): void {
  scene.drawer.onUpdate({
    sessionUpdate: "tool_call_update",
    toolCallId: result.id,
    status: "completed",
    rawOutput: leftRunningText(result.step, SLEEP),
  });
}

function isSystem(frame: JsonRecord, subtype: string): boolean {
  return frame.type === "system" && frame.subtype === subtype;
}

/** The rows Desktop was shown for a tool use, oldest first. */
function rowsOf(scene: Scene, toolUseId: string): readonly string[] {
  return scene.frames
    .filter((frame) => isSystem(frame, "task_started") && frame.tool_use_id === toolUseId)
    .flatMap((frame) => stringField(frame, "task_id") ?? []);
}

/** The one row Desktop was shown for a tool use. */
function rowOf(scene: Scene, toolUseId: string): string {
  return rowsOf(scene, toolUseId)[0] ?? "";
}

/** The ends Desktop was told for a row, in order. */
function endsOf(scene: Scene, rowId: string): readonly string[] {
  return scene.frames
    .filter((frame) => isSystem(frame, "task_notification") && frame.task_id === rowId)
    .map((frame) => stringField(frame, "status") ?? "");
}

/** How often the log says that two launches could be the given use of the id `REUSED`. */
function conflictsOf(scene: Scene, use: number): number {
  return scene.logs.filter(
    (line) => line.includes(`task=${REUSED}#${use} `) && line.includes("outcome=launch_binding_conflict"),
  ).length;
}

/** The rows of Desktop's latest background list. */
function listedRows(scene: Scene): readonly string[] {
  const latest = scene.frames.findLast((frame) => isSystem(frame, "background_tasks_changed"));
  return arrayField(latest, "tasks")
    .filter(isJsonRecord)
    .flatMap((task) => stringField(task, "task_id") ?? []);
}

/** The tool uses Desktop was drawn a card for, in order. */
function cardsOf(scene: Scene): readonly string[] {
  return scene.frames.flatMap((frame) => {
    const block = recordField(recordField(frame, "event"), "content_block");
    if (block?.type !== "tool_use") {
      return [];
    }
    return stringField(block, "id") ?? [];
  });
}

/** The tool uses Desktop was given a result for, in order. */
function resultsOf(scene: Scene): readonly string[] {
  return scene.frames
    .filter((frame) => frame.type === "user")
    .flatMap((frame) => arrayField(recordField(frame, "message"), "content"))
    .filter(isJsonRecord)
    .flatMap((block) => stringField(block, "tool_use_id") ?? []);
}

export type { Scene };
export {
  answerCall,
  beginCommand,
  beginTool,
  begun,
  cardsOf,
  conflictsOf,
  drawTranscriptResult,
  endsOf,
  leftRunningText,
  listedRows,
  REUSED,
  resultsOf,
  rowOf,
  rowsOf,
  SLEEP,
  STEP_A,
  STEP_B,
  STEP_C,
  STEP_D,
  STEP_LATER,
  sceneOf,
  TURN_CANCELLED,
  TURN_END,
  taskName,
  tellTask,
};
