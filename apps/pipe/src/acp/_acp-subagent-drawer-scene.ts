import { createFakeSubagentWatch, type FakeSubagentControl } from "./_acp-fake-stores.ts";
import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, stringField, wireObject } from "./acp-json.policy.ts";
import { createTurnDrawer, type TurnDrawer } from "./acp-turn.service.ts";

/*
 * A turn drawer on its own with subagents on it, for the tests of what a stop made of one does
 * (`acp-subagent-cancel.service.test.ts`) and of which row an acknowledgement is attributed to
 * (`acp-subagent-join.service.test.ts`). What `agy` says on its stream is given to the drawer as updates, what
 * Desktop is told is read from the frames it writes, and the watcher of each subagent's transcript is the fake at the
 * edge.
 */

const CLOCK = 1_700_000_000_000;
/** The parent conversation the drawer's connection speaks for, and that connection's own name. */
const PARENT = "agy-parent-1";
const GENERATION = "00000000000000000000000000000000.1";

interface DrawerScene {
  readonly drawer: TurnDrawer;
  readonly frames: JsonRecord[];
  readonly logs: string[];
  readonly watch: FakeSubagentControl;
}

function drawerScene(): DrawerScene {
  const frames: JsonRecord[] = [];
  const logs: string[] = [];
  const watch = createFakeSubagentWatch();
  let ids = 0;
  const uuid = (): string => {
    ids += 1;
    return `id-${ids}`;
  };
  const drawer = createTurnDrawer({
    owner: { sessionId: "s-1", cwd: "/repo", version: "2.1.0", entrypoint: "claude-desktop" },
    parentSessionId: PARENT,
    generation: GENERATION,
    now: () => CLOCK,
    uuid,
    newTaskRowId: () => `row-${uuid()}`,
    subagentWatch: watch.port,
    writeLine: (line: JsonRecord): void => {
      frames.push(line);
    },
    log: (line: string): void => {
      logs.push(line);
    },
    transcript: { readExisting: () => Promise.resolve(undefined), appendLine: () => Promise.resolve() },
  });
  drawer.beginTurn({ model: "gem", isSilent: false });
  return { drawer, frames, logs, watch };
}

/** `agy` spawns a subagent on its stream and answers the spawn, naming no conversation. Gives Desktop's row for it. */
function spawn(scene: DrawerScene, callId: string): string {
  scene.drawer.onUpdate(
    {
      sessionUpdate: "tool_call",
      toolCallId: callId,
      name: "invoke_subagent",
      title: "Reviewer",
      kind: "other",
      rawInput: wireObject([
        ["Prompt", "Audit the diff"],
        ["Role", "Reviewer"],
        ["TypeName", "research"],
      ]),
    },
    "driver",
  );
  scene.drawer.onUpdate(
    { sessionUpdate: "tool_call_update", toolCallId: callId, status: "completed", content: [] },
    "driver",
  );
  const started = scene.frames.findLast(
    (line) => line.subtype === "task_started" && line.tool_use_id === callId,
  );
  const row = stringField(started, "task_id");
  if (row === undefined) {
    throw new Error(`no row for ${callId}`);
  }
  return row;
}

/** `agy` names the conversation of a spawn in an update of that spawn's own call. */
function nameByDriver(
  scene: DrawerScene,
  spawned: { readonly callId: string; readonly conversationId: string },
): void {
  scene.drawer.onUpdate(
    {
      sessionUpdate: "tool_call_update",
      toolCallId: spawned.callId,
      status: "in_progress",
      rawOutput: { conversationId: spawned.conversationId },
    },
    "driver",
  );
}

/** `agy` confirms a subagent's end on its stream: its spawn's own call ends, cancelled or failed. */
function endByDriver(scene: DrawerScene, callId: string, status: "cancelled" | "failed"): void {
  scene.drawer.onUpdate({ sessionUpdate: "tool_call_update", toolCallId: callId, status }, "driver");
}

/** The ends Desktop was told of the call's row, in order. */
function endsOf(scene: DrawerScene, callId: string): readonly unknown[] {
  return scene.frames
    .filter((line) => line.subtype === "task_notification" && line.tool_use_id === callId)
    .map((line) => line.status);
}

/** The rows Desktop was last told are running. */
function listed(scene: DrawerScene): readonly unknown[] {
  const last = scene.frames.findLast((line) => line.subtype === "background_tasks_changed");
  return arrayField(last, "tasks")
    .filter(isJsonRecord)
    .map((task) => task.task_id);
}

export type { DrawerScene };
export { drawerScene, endByDriver, endsOf, GENERATION, listed, nameByDriver, PARENT, spawn };
