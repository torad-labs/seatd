import {
  backgroundedCall,
  endsOf,
  listedNow,
  lose,
  rowsShownFor,
  shownTimes,
  TASK,
} from "./_acp-carried-rows-scene.ts";
import { run } from "./_acp-carried-scene.ts";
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
 * at a step of its own. And what the test of a call named by another call's task shares with them
 * (`acp-launch-waiting-names.service.integration.test.ts`): a call left waiting for its launch, another call whose
 * launch is recorded under the same task's name, the rows brought to where Desktop asks about them, and its Stop.
 * Each shell is a real process, started as `agy` starts one and owned by the test.
 */

/** Readable beyond its owner: such a record is another's as far as anything shows, and is not read. */
const OPEN_TO_OTHERS = "644";
const OWNER_ONLY = "600";

/** The face the second use of the call id is shown under. */
const SECOND_USE = `${OPEN_CALL}_r2`;
/** Long enough for a signal that was sent to have ended the shell. */
const SETTLE_MS = 400;
/** The step a later use is announced at, and the task `agy` makes of it there: a name that is its alone. */
const LATER_STEP = 8;
const LATER_TASK = `${CONVERSATION}/task-${LATER_STEP}`;
/** Another call of the connection's, whose id `agy` uses for nothing else. */
const OTHER_CALL = "call-other";

/** Whether the first use's launch is witnessed before `agy` reports the first use's end, or only after it. */
type FirstLaunch = "witnessed_first" | "ended_first";

function witnessOf(scene: ReconnectScene): LaunchWitness {
  const [witness] = scene.witnesses;
  if (witness === undefined) {
    throw new Error("the connection has no witness");
  }
  return witness;
}

/** `agy` ends the turn it holds open, over whatever call is still running: as cancelled, or by itself. */
async function turnEnded(scene: ReconnectScene, stopReason: "cancelled" | "end_turn"): Promise<void> {
  const asked = (await scene.wire()).split("\n").findLast((line) => line.includes('"session/prompt"'));
  const id = numberField(parseJsonRecordLine(asked ?? ""), "id");
  if (id === undefined) {
    throw new Error("the agent was sent no prompt");
  }
  await scene.agentSays({ jsonrpc: "2.0", id, result: { stopReason } });
  await waitUntil(() => scene.emitted.some((line) => line.type === "result"), "the turn's end");
}

/** `agy` ends the turn it holds open as cancelled, as it does when the turn is interrupted under a running call. */
async function turnCancelled(scene: ReconnectScene): Promise<void> {
  await turnEnded(scene, "cancelled");
}

/** The hook announces the first use at the scene's own step, and a real shell runs it. */
async function firstUseLaunched(witness: LaunchWitness, started: End[]): Promise<Launched> {
  const line = await announcedCommand(witness, commandCall(OPEN_CALL, COMMAND, CONVERSATION));
  const shell = startedUnder(witness, started, { command: line });
  await waitReady(shell);
  await recorded(witness, OPEN_CALL);
  return shell;
}

/** The record a witness's folder keeps of the launches announced with a call's id. */
function idRecordOf(witness: LaunchWitness, callId: string): string {
  return `${witness.dir}/names/call.${new Bun.CryptoHasher("sha256").update(callId).digest("hex")}`;
}

/**
 * The first use of the call id is run by a real shell that outlives the end `agy` reports of it; the id is then used
 * again, for a command no hook has announced. No word of the first use comes between its launch and its end. With
 * `idRecord` unread, what the witness holds under the id cannot be read while the second use begins, and reads again
 * once that use's row is shown. Answers the first use's shell and the second use's row.
 */
async function reusedWithEarlierShellAlive(
  scene: ReconnectScene,
  started: End[],
  order: FirstLaunch = "witnessed_first",
  idRecord: "read" | "unread" = "read",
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
  if (idRecord === "unread") {
    run("chmod", OPEN_TO_OTHERS, idRecordOf(witness, OPEN_CALL));
  }
  try {
    await scene.agentSays(commandRun(OPEN_CALL, COMMAND));
    await waitUntil(() => rowsShownFor(scene, SECOND_USE).length === 1, "the second use's row");
  } finally {
    if (idRecord === "unread") {
      run("chmod", OWNER_ONLY, idRecordOf(witness, OPEN_CALL));
    }
  }
  return { shell, row: taskRowId(scene.emitted, SECOND_USE) };
}

/** A second launch of this call id, at its own step, before either step's answer need arrive. */
async function laterUseLaunched(scene: ReconnectScene, started: End[]): Promise<Launched> {
  const witness = witnessOf(scene);
  const call = { ...commandCall(OPEN_CALL, COMMAND, CONVERSATION), stepIdx: LATER_STEP };
  const shell = startedUnder(witness, started, { command: await announcedCommand(witness, call) });
  await waitReady(shell);
  await recorded(witness, LATER_TASK);
  return shell;
}

async function laterUseAnswered(scene: ReconnectScene): Promise<string> {
  const text = `Tool is running as a background task with task id: ${LATER_TASK}\nTask Description: ${COMMAND}`;
  await scene.agentSays(commandEnd(OPEN_CALL, text));
  await waitUntil(() => rowsShownFor(scene, LATER_TASK).length === 1, "the later use's task");
  return taskRowId(scene.emitted, LATER_TASK);
}

async function laterUseLeftRunning(
  scene: ReconnectScene,
  started: End[],
): Promise<{ readonly shell: Launched; readonly row: string }> {
  const shell = await laterUseLaunched(scene, started);
  return { shell, row: await laterUseAnswered(scene) };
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

/** The connection's turn is left open on its call, whose row Desktop is shown: answers that row. */
async function openCallShown(scene: ReconnectScene): Promise<string> {
  await scene.leaveNextPromptOpen();
  scene.say("first");
  await waitUntil(() => rowsShownFor(scene, OPEN_CALL).length === 1, "the open call's row");
  return taskRowId(scene.emitted, OPEN_CALL);
}

/**
 * The connection's open call is answered as left running as the task of the scene's own step, while no launch is
 * recorded for it under any name: its task's row waits for its launch. Answers that row.
 */
async function namedWithNoLaunch(scene: ReconnectScene): Promise<string> {
  await scene.agentSays(backgroundedCall());
  await waitUntil(() => rowsShownFor(scene, TASK).length === 1, "the waiting call's task");
  return taskRowId(scene.emitted, TASK);
}

/**
 * The hook is asked about another call at the scene's own step, so its launch is recorded under the very name of
 * that step's task, and a real shell runs it. `agy` has said nothing of that call. Answers that shell.
 */
async function otherCallLaunched(scene: ReconnectScene, started: End[]): Promise<Launched> {
  const witness = witnessOf(scene);
  const line = await announcedCommand(witness, commandCall(OTHER_CALL, COMMAND, CONVERSATION));
  const shell = startedUnder(witness, started, { command: line });
  await waitReady(shell);
  await recorded(witness, OTHER_CALL);
  return shell;
}

/** `agy` announces the other call, and Desktop is shown its row: answers that row. */
async function otherCallShown(scene: ReconnectScene): Promise<string> {
  await scene.agentSays(commandRun(OTHER_CALL, COMMAND));
  await waitUntil(() => rowsShownFor(scene, OTHER_CALL).length === 1, "the other call's row");
  return taskRowId(scene.emitted, OTHER_CALL);
}

/**
 * Another call is announced by the hook at the scene's own step, so under the very name of that step's task, and is
 * run by a real shell that outlives the end `agy` reports of it. Answers that shell.
 */
async function otherCallRunAndEnded(scene: ReconnectScene, started: End[]): Promise<Launched> {
  const shell = await otherCallLaunched(scene, started);
  const row = await otherCallShown(scene);
  await scene.agentSays(commandEnd(OTHER_CALL, "done"));
  await waitUntil(() => endsOf(scene, row).length === 1, "the other call's reported end");
  return shell;
}

/** What the folder's record of a row says: the name its launch may be looked up by, and its launch. */
async function recordedOf(
  witness: LaunchWitness,
  row: string,
): Promise<{ readonly launchName: string | undefined; readonly launch: string | undefined }> {
  const text = await Bun.file(`${witness.dir}/rows/${row}.json`).text();
  const record = parseJsonRecordLine(text.trim());
  return { launchName: stringField(record, "launchName"), launch: stringField(record, "launch") };
}

/** What the folder's record of a row says of its launch. */
async function recordedLaunchOf(witness: LaunchWitness, row: string): Promise<string | undefined> {
  return (await recordedOf(witness, row)).launch;
}

/** Where the rows are when Desktop asks: on their connection, after its `agy` is lost, or in the session resumed. */
type RowState = "live" | "detached" | "resumed";
const ROW_STATES: readonly RowState[] = ["live", "detached", "resumed"];

/** Brings the rows to `state`, and answers the session Desktop then asks. */
async function broughtTo(
  state: RowState,
  scene: ReconnectScene,
  at: { readonly witness: LaunchWitness; readonly rows: readonly string[] },
): Promise<ReconnectScene> {
  if (state === "live") {
    return scene;
  }
  await lose(scene, at.witness);
  if (state === "detached") {
    return scene;
  }
  const resumed = await scene.resumed();
  resumed.say("go on");
  await waitUntil(
    () => at.rows.every((row) => shownTimes(resumed, row) === 1),
    "the resumed session to show the rows",
  );
  return resumed;
}

/** What became of a Stop of Desktop's: its answer, what ended `shell`, the ends the row was told, and the list. */
interface StopOutcome {
  readonly answer: unknown;
  readonly signal: Launched["signalCode"];
  readonly ends: readonly unknown[];
  readonly isListed: boolean;
}

/** A Stop that took effect: the row's own shell was ended by the stop's signal, and the row is told so and gone. */
const STOPPED: StopOutcome = { answer: "success", signal: "SIGTERM", ends: ["stopped"], isListed: false };

/** Desktop stops a row whose own launch is `shell`. A Stop that is answered as done is waited on until it shows. */
async function stopOf(
  desktop: ReconnectScene,
  stop: { readonly row: string; readonly shell: Launched; readonly requestId: string },
): Promise<StopOutcome> {
  const answer = recordField(await desktop.stop(stop.row, stop.requestId), "response")?.subtype;
  if (answer === "success") {
    await stop.shell.exited;
    await waitUntil(() => endsOf(desktop, stop.row).length === 1, "the stopped row's end");
    await waitUntil(() => !listedNow(desktop).includes(stop.row), "the stopped row leave the list");
  }
  return {
    answer,
    signal: stop.shell.signalCode,
    ends: endsOf(desktop, stop.row).map((end) => end.status),
    isListed: listedNow(desktop).includes(stop.row),
  };
}

/** What Desktop was answered a Stop with, when it was refused. */
function errorOf(reply: JsonRecord | undefined): unknown {
  const response = recordField(reply, "response");
  return { subtype: response?.subtype, error: response?.error };
}

export type { FirstLaunch, RowState };
export {
  broughtTo,
  errorOf,
  firstUseLaunched,
  laterUseAnswered,
  laterUseLaunched,
  laterUseLeftRunning,
  namedWithNoLaunch,
  openCallShown,
  otherCallLaunched,
  otherCallRunAndEnded,
  otherCallShown,
  ROW_STATES,
  recordedLaunchOf,
  recordedOf,
  reusedWithEarlierShellAlive,
  SECOND_USE,
  SETTLE_MS,
  STOPPED,
  stopOf,
  turnCancelled,
  turnEnded,
  usedAgainAndLeftRunning,
  witnessOf,
};
