import { endsOf, rowsShownFor } from "./_acp-carried-rows-scene.ts";
import { taskRowId } from "./_acp-fake.ts";
import { commandEnd, commandRun } from "./_acp-launch-session-scene.ts";
import { announcedCommand, commandCall, recorded, waitReady } from "./_acp-launch-witness-scene.ts";
import type { End } from "./_acp-owned-processes.ts";
import { COMMAND, CONVERSATION, OPEN_CALL, type ReconnectScene } from "./_acp-reconnect-scene.ts";
import { type Launched, startedUnder } from "./_acp-reconnect-shells.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { numberField, parseJsonRecordLine, recordField, stringField } from "./acp-json.policy.ts";
import type { LaunchWitness } from "./acp-launch-witness.adapter.ts";

/*
 * What the tests of a call id `agy` uses again share (`acp-launch-reuse-carried.service.integration.test.ts`,
 * `acp-launch-reuse-names.service.integration.test.ts`), over the connection-replacement scene: the first use of the
 * id run by a real shell under the connection's own witness, the id used again, and a later use announced by the hook
 * at a step of its own. Each shell is a real process, started as `agy` starts one and owned by the test.
 */

/** The face the second use of the call id is shown under. */
const SECOND_USE = `${OPEN_CALL}_r2`;
/** Long enough for a signal that was sent to have ended the shell. */
const SETTLE_MS = 400;
/** The step a later use is announced at, and the task `agy` makes of it there: a name that is its alone. */
const LATER_STEP = 8;
const LATER_TASK = `${CONVERSATION}/task-${LATER_STEP}`;

/** Whether the first use's launch is witnessed before `agy` reports the first use's end, or only after it. */
type FirstLaunch = "witnessed_first" | "ended_first";

function witnessOf(scene: ReconnectScene): LaunchWitness {
  const [witness] = scene.witnesses;
  if (witness === undefined) {
    throw new Error("the connection has no witness");
  }
  return witness;
}

/** `agy` ends the turn it holds open as cancelled, as it does when the turn is interrupted under a running call. */
async function turnCancelled(scene: ReconnectScene): Promise<void> {
  const asked = (await scene.wire()).split("\n").findLast((line) => line.includes('"session/prompt"'));
  const id = numberField(parseJsonRecordLine(asked ?? ""), "id");
  if (id === undefined) {
    throw new Error("the agent was sent no prompt");
  }
  await scene.agentSays({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
  await waitUntil(() => scene.emitted.some((line) => line.type === "result"), "the cancelled turn's end");
}

/** The hook announces the first use at the scene's own step, and a real shell runs it. */
async function firstUseLaunched(witness: LaunchWitness, started: End[]): Promise<Launched> {
  const line = await announcedCommand(witness, commandCall(OPEN_CALL, COMMAND, CONVERSATION));
  const shell = startedUnder(witness, started, { command: line });
  await waitReady(shell);
  await recorded(witness, OPEN_CALL);
  return shell;
}

/**
 * The first use of the call id is run by a real shell that outlives the end `agy` reports of it; the id is then used
 * again, for a command no hook has announced. No word of the first use comes between its launch and its end. Answers
 * the first use's shell and the second use's row.
 */
async function reusedWithEarlierShellAlive(
  scene: ReconnectScene,
  started: End[],
  order: FirstLaunch = "witnessed_first",
): Promise<{ readonly shell: Launched; readonly row: string }> {
  await scene.leaveNextPromptOpen();
  scene.say("first");
  await waitUntil(() => rowsShownFor(scene, OPEN_CALL).length === 1, "the first use's row");
  const witness = witnessOf(scene);
  const earlier = taskRowId(scene.emitted, OPEN_CALL);
  let shell: Launched | undefined;
  if (order === "witnessed_first") {
    shell = await firstUseLaunched(witness, started);
  }
  await scene.agentSays(commandEnd(OPEN_CALL, "done"));
  await waitUntil(() => endsOf(scene, earlier).length === 1, "the first use's reported end");
  shell ??= await firstUseLaunched(witness, started);
  await scene.agentSays(commandRun(OPEN_CALL, COMMAND));
  await waitUntil(() => rowsShownFor(scene, SECOND_USE).length === 1, "the second use's row");
  return { shell, row: taskRowId(scene.emitted, SECOND_USE) };
}

/**
 * The id's newest use is announced by the hook at a step of its own, run by a real shell and left running by `agy`
 * as the task of that step. Answers its shell and its task's row.
 */
async function laterUseLeftRunning(
  scene: ReconnectScene,
  started: End[],
): Promise<{ readonly shell: Launched; readonly row: string }> {
  const witness = witnessOf(scene);
  const call = { ...commandCall(OPEN_CALL, COMMAND, CONVERSATION), stepIdx: LATER_STEP };
  const shell = startedUnder(witness, started, { command: await announcedCommand(witness, call) });
  await waitReady(shell);
  await recorded(witness, LATER_TASK);
  const text = `Tool is running as a background task with task id: ${LATER_TASK}\nTask Description: ${COMMAND}`;
  await scene.agentSays(commandEnd(OPEN_CALL, text));
  await waitUntil(() => rowsShownFor(scene, LATER_TASK).length === 1, "the later use's task");
  return { shell, row: taskRowId(scene.emitted, LATER_TASK) };
}

/**
 * The id is used once more after its newest use was answered, and that use is a legitimate launch of its own:
 * announced at its own step, run by a real shell and left running as that step's task (`laterUseLeftRunning`).
 */
async function usedAgainAndLeftRunning(
  scene: ReconnectScene,
  started: End[],
): Promise<{ readonly shell: Launched; readonly row: string }> {
  const shown = scene.emitted.filter((line) => line.subtype === "task_started").length;
  await scene.agentSays(commandRun(OPEN_CALL, COMMAND));
  await waitUntil(
    () => scene.emitted.filter((line) => line.subtype === "task_started").length === shown + 1,
    "the next use's row",
  );
  return await laterUseLeftRunning(scene, started);
}

/** What the folder's record of a row says of its launch. */
async function recordedLaunchOf(witness: LaunchWitness, row: string): Promise<string | undefined> {
  const text = await Bun.file(`${witness.dir}/rows/${row}.json`).text();
  return stringField(parseJsonRecordLine(text.trim()), "launch");
}

/** What Desktop was answered a Stop with, when it was refused. */
function errorOf(reply: JsonRecord | undefined): unknown {
  const response = recordField(reply, "response");
  return { subtype: response?.subtype, error: response?.error };
}

export type { FirstLaunch };
export {
  errorOf,
  firstUseLaunched,
  laterUseLeftRunning,
  recordedLaunchOf,
  reusedWithEarlierShellAlive,
  SECOND_USE,
  SETTLE_MS,
  turnCancelled,
  usedAgainAndLeftRunning,
  witnessOf,
};
