import type { JsonRecord, TurnEnd } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import type { CommandStopTarget } from "./acp-session-deps.types.ts";
import { createTurnDrawer, type TurnDrawer } from "./acp-turn.service.ts";

/*
 * A turn drawer on its own, for the tests of what Desktop is shown of an invocation
 * (`acp-task-lifecycle.service.test.ts`, `acp-task-release.service.test.ts`): what `agy` says is given to it as ACP
 * updates, what Desktop is told is read from the frames it writes, and the connection's launch witness is a table of
 * the names it recorded and of the launches it was asked to watch, each settled as the test says the witness saw.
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
  /** What the connection's witness recorded: the call each task name was announced with. */
  readonly witnessed: Map<string, string | "ambiguous">;
  /**
   * What the connection's witness recorded under each name `agy` gave: the token of the one launch announced with
   * it, or `ambiguous` once a second launch was announced with the same name.
   */
  readonly tokens: Map<string, string | "ambiguous">;
  /**
   * The launches the drawer asked the witness to watch, by the token it asked with. The test settles each as the
   * witness would: `true` once the launch's group is seen gone, `false` when the connection closes first.
   */
  readonly watches: Map<string, PromiseWithResolvers<boolean>>;
}

interface SceneOptions {
  /** False for a connection with no launch witness: it records no name and watches no launch. */
  readonly isWitnessed?: boolean;
  /** The connection's number; none for a connection that gives none. */
  readonly generation?: string | undefined;
}

function sceneOf(options: SceneOptions = {}): Scene {
  const frames: JsonRecord[] = [];
  const logs: string[] = [];
  const witnessed = new Map<string, string | "ambiguous">();
  const tokens = new Map<string, string | "ambiguous">();
  const watches = new Map<string, PromiseWithResolvers<boolean>>();
  let generation: string | undefined = GENERATION;
  if ("generation" in options) {
    ({ generation } = options);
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
    log: (line: string): void => {
      logs.push(line);
    },
    transcript: { readExisting: () => Promise.resolve(undefined), appendLine: () => Promise.resolve() },
    generation,
    // No wait is left for `agy`'s own report once a launch is seen gone: each test says which came first.
    stopSettleMs: 0,
    ...(options.isWitnessed !== false && {
      launchBindings: {
        callOf: (name: string): string | "ambiguous" | undefined => witnessed.get(name),
        tokenOf: (name: string): string | "ambiguous" | undefined => tokens.get(name),
      },
      watchLaunch: (target: CommandStopTarget): Promise<boolean> | undefined => {
        if (target.token === undefined) {
          return undefined;
        }
        const watch = watches.get(target.token) ?? Promise.withResolvers<boolean>();
        watches.set(target.token, watch);
        return watch.promise;
      },
    }),
  });
  drawer.beginTurn({ model: "gem", isSilent: false });
  return { drawer, frames, logs, witnessed, tokens, watches };
}

/** The name `agy` gives the task it leaves of the call made at `step`. */
function taskName(step: number): string {
  return `${CONVERSATION}/task-${step}`;
}

/** `agy`'s words for a call it left running as a task. */
function leftRunningText(step: number, command: string): string {
  return `Tool is running as a background task with task id: ${taskName(step)}\nTask Description: ${command}`;
}

/** The token the hook gives the launch of the command begun at `step`. */
function launchToken(step: number): string {
  return `launch-of-step-${step}`;
}

/** The hook records a launch under each name `agy` gave it: a name a second launch claims names neither. */
function announce(scene: Scene, launch: { readonly names: readonly string[]; readonly token: string }): void {
  for (const name of launch.names) {
    let recorded: string | "ambiguous" = launch.token;
    if (scene.tokens.has(name) && scene.tokens.get(name) !== launch.token) {
      recorded = "ambiguous";
    }
    scene.tokens.set(name, recorded);
  }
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
  scene.witnessed.set(taskName(call.step), call.id);
  if (call.isAnnounced !== false) {
    announce(scene, { names: [call.id, taskName(call.step)], token: launchToken(call.step) });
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
    "acp",
  );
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
    "acp",
  );
}

/** `agy` answers a call over ACP. */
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
    "acp",
  );
}

/** `agy`'s transcript tells of a task, which the caller ties to the call `origin` when it gives one. */
function tellTask(
  scene: Scene,
  task: { readonly step: number; readonly origin?: string; readonly description?: string },
): void {
  scene.drawer.registerExternalTask({
    taskId: taskName(task.step),
    taskType: "local_bash",
    description: task.description ?? SLEEP,
    isBackgrounded: true,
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

/** The ends Desktop was told for a row, in order. */
function endsOf(scene: Scene, rowId: string): readonly string[] {
  return scene.frames
    .filter((frame) => isSystem(frame, "task_notification") && frame.task_id === rowId)
    .map((frame) => stringField(frame, "status") ?? "");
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
  cardsOf,
  drawTranscriptResult,
  endsOf,
  launchToken,
  leftRunningText,
  listedRows,
  resultsOf,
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
