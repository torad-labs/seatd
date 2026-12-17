import { taskRowId, updateEnvelope } from "./_acp-fake.ts";
import { announcedCommand, commandCall, recorded, STEP, waitReady } from "./_acp-launch-witness-scene.ts";
import { type End, waitFor } from "./_acp-owned-processes.ts";
import { COMMAND, CONVERSATION, OPEN_CALL, type ReconnectScene } from "./_acp-reconnect-scene.ts";
import { type Launched, startedUnder } from "./_acp-reconnect-shells.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import type { LaunchWitness } from "./acp-launch-witness.adapter.ts";

/*
 * What the tests of a carried command's rows share (`acp-carried-rows.service.integration.test.ts`): a command left
 * running as a task by a real shell under a connection's own witness, that connection's `agy` lost, the next one
 * opened, and what Desktop was told of a row.
 */

/** The task `agy` makes of the call, which the hook announces at `STEP`: the same name on either connection. */
const TASK = `${CONVERSATION}/task-${STEP}`;
const CARRIED_TEST_MS = 30_000;

/** What `agy` says of the call once it has left the command running as the task it names. */
function backgroundedCall(): JsonRecord {
  const text = `Tool is running as a background task with task id: ${TASK}\nTask Description: ${COMMAND}`;
  return updateEnvelope({
    sessionUpdate: "tool_call_update",
    toolCallId: OPEN_CALL,
    status: "completed",
    content: [{ type: "content", content: { type: "text", text } }],
  });
}

function rowsShownFor(scene: ReconnectScene, toolUseId: string): readonly unknown[] {
  return scene.emitted
    .filter((line) => line.subtype === "task_started" && line.tool_use_id === toolUseId)
    .map((line) => line.task_id);
}

function endsOf(scene: ReconnectScene, row: string): readonly JsonRecord[] {
  return scene.emitted.filter((line) => line.subtype === "task_notification" && line.task_id === row);
}

/** What a row said of itself while it was shown: each summary Desktop was given for it, in order. */
function saidOf(scene: ReconnectScene, row: string): readonly unknown[] {
  return scene.emitted
    .filter((line) => line.subtype === "task_progress" && line.task_id === row)
    .map((line) => line.summary);
}

const ROW_FILE = /\.json$/u;

/** The rows a connection's folder records, by their ids. */
async function recordedRows(witness: LaunchWitness): Promise<readonly string[]> {
  const names = await Array.fromAsync(new Bun.Glob("*.json").scan({ cwd: `${witness.dir}/rows` }));
  return names.map((name) => name.replace(ROW_FILE, "")).toSorted();
}

/** The rows Desktop was last told are running, as the frame's own text: a row is listed when its id is in it. */
function listedNow(scene: ReconnectScene): string {
  const last = scene.emitted.findLast((line) => line.subtype === "background_tasks_changed");
  return JSON.stringify(last?.tasks ?? []);
}

/**
 * The connection's open call is run by a real shell and left running by `agy` as a task: the task's row. The shell
 * runs the scene's command unless another is given.
 */
async function leftRunning(
  scene: ReconnectScene,
  how: {
    readonly witness: LaunchWitness;
    readonly started: End[];
    readonly rows: number;
    readonly command?: string | undefined;
  },
): Promise<{ readonly shell: Launched; readonly row: string }> {
  const call = commandCall(OPEN_CALL, how.command ?? COMMAND, CONVERSATION);
  const line = await announcedCommand(how.witness, call);
  const shell = startedUnder(how.witness, how.started, { command: line });
  await waitReady(shell);
  await recorded(how.witness, OPEN_CALL);
  await scene.agentSays(backgroundedCall());
  await waitUntil(() => new Set(rowsShownFor(scene, TASK)).size === how.rows, "the task's row");
  return { shell, row: taskRowId(scene.emitted, TASK) };
}

/**
 * The first connection leaves a command running as a task, and its `agy` dies. The command is the scene's, or the one
 * `commandIn` makes for the connection's own folder.
 */
async function lostWithCommand(
  scene: ReconnectScene,
  started: End[],
  how: { commandIn?(witness: LaunchWitness): string } = {},
): Promise<{ readonly old: LaunchWitness; readonly shell: Launched; readonly row: string }> {
  await scene.leaveNextPromptOpen();
  scene.say("first");
  await waitUntil(() => rowsShownFor(scene, OPEN_CALL).length === 1, "the first connection's call");
  const [old] = scene.witnesses;
  if (old === undefined) {
    throw new Error("the first connection has no witness");
  }
  const left = await leftRunning(scene, { witness: old, started, rows: 1, command: how.commandIn?.(old) });
  return { old, ...left };
}

/** The `agent`th `agy` started dies, the first unless said, and the witness of its connection closes. */
async function lose(scene: ReconnectScene, old: LaunchWitness, agent = 0): Promise<void> {
  scene.crashAgent(agent);
  await waitFor(
    async () => !(await Bun.file(`${old.dir}/.agents/hooks.json`).exists()),
    "the dead connection's hook go",
    () => scene.isOver(),
  );
}

/** How many times Desktop was shown the row: once on the connection it began on, and once on each it was carried to. */
function shownTimes(scene: ReconnectScene, row: string): number {
  return scene.emitted.filter((line) => line.subtype === "task_started" && line.task_id === row).length;
}

/** The conversation goes on in a second `agy`, whose turn is open on a call of the same id. */
async function reopened(scene: ReconnectScene): Promise<LaunchWitness> {
  scene.say("second");
  await waitUntil(() => scene.witnesses.length === 2, "the second connection");
  await waitUntil(() => rowsShownFor(scene, OPEN_CALL).length === 2, "the second connection's call");
  const [, next] = scene.witnesses;
  if (next === undefined) {
    throw new Error("the second connection has no witness");
  }
  return next;
}

export {
  backgroundedCall,
  CARRIED_TEST_MS,
  endsOf,
  leftRunning,
  listedNow,
  lose,
  lostWithCommand,
  recordedRows,
  reopened,
  rowsShownFor,
  saidOf,
  shownTimes,
  TASK,
};
