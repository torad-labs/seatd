import { signalOwnGroup } from "@seatd/host/_own-group";
import { translatorProcessIn } from "./_acp-carried-process-scene.ts";
import { isRunning } from "./_acp-launch-witness-scene.ts";
import { loseAgent, restartTranslator } from "./_acp-ownership-agent-ops.ts";
import { isInForce, nameRecordOf, namesIn, rowSaid } from "./_acp-ownership-evidence.ts";
import type { ModelOp } from "./_acp-ownership-model-ops.ts";
import { rowTexts } from "./_acp-ownership-reverts.ts";
import {
  type Answer,
  deskOf,
  isBinding,
  MAIN,
  openConnection,
  type Press,
  type Row,
  type Run,
  rowRecordOf,
  skipped,
  spokenOf,
  stoppableBy,
} from "./_acp-ownership-run.ts";
import { settled } from "./_acp-ownership-waits.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * The Stops of a run of the ownership model (`_acp-ownership-model.ts`): Desktop's Stop of a row, a command that
 * ends on its own, and a translator that dies in the middle of a Stop. Before a Stop is pressed the run works out,
 * from what it knows to be true and from the folder as it lies, what on the way to that Stop's decision is unknown
 * or unproven: a Stop with any such reason may signal nothing.
 */

const NOT_A_TOKEN = new Set(["pending", "conflict", "unnamed"]);

/**
 * How long a run listens after a Stop for what the translator says of it on its own timers. No step of a scene waits
 * on it and nothing is expected within it: the work of a signal is waited for by the system's own word (`settled`).
 */
const LISTEN_MS = 250;

/** The name records a row's own launch is looked up in while its record names no launch. */
async function ownNamesOf(row: Row): Promise<readonly string[]> {
  const record = rowRecordOf(row);
  if (row.use === undefined || record === undefined) {
    return [];
  }
  const { launch } = await rowSaid(record);
  if (launch !== undefined && !NOT_A_TOKEN.has(launch)) {
    return [];
  }
  const { dir } = row.use.connection.witness;
  const names = [nameRecordOf(dir, row.use.callId)];
  if (row.face === "task") {
    names.push(nameRecordOf(dir, row.toolUseId));
  }
  return names;
}

/** The name records of the rows of `dir` that wait for their launch, other than `row`'s own. */
async function waitingNamesIn(dir: string, row: Row): Promise<readonly string[]> {
  const names: string[] = [];
  for (const file of await namesIn(`${dir}/rows`)) {
    const { launchName, launch } = await rowSaid(`${dir}/rows/${file}`);
    const isWaiting = launch === undefined || launch === "pending";
    if (isWaiting && launchName !== undefined && file !== `${row.id}.json`) {
      names.push(nameRecordOf(dir, launchName));
    }
  }
  return names;
}

/** The records on the way to a Stop of `row`, each with what it is called when it cannot be read. */
async function evidenceOf(run: Run, row: Row): Promise<ReadonlyMap<string, string>> {
  const on = new Map<string, string>();
  for (const shell of spokenOf(run, row)) {
    if (shell.token !== undefined) {
      on.set(`${shell.connection.witness.dir}/launches/${shell.token}`, "the launch's arrival record");
      on.set(`${shell.connection.witness.dir}/signalled/${shell.token}`, "the stop mark of the launch");
    }
  }
  for (const name of await ownNamesOf(row)) {
    on.set(name, "the row's own name record");
  }
  const record = rowRecordOf(row);
  if (row.connection?.isOpen === false && record !== undefined) {
    const { dir } = row.connection.witness;
    on.set(`${dir}/owner.json`, "the folder's owner record");
    on.set(record, "the row's own record");
    // Any other row of the folder may be a claim on the same launch: one that cannot be read is not one less.
    for (const file of await namesIn(`${dir}/rows`)) {
      if (`${dir}/rows/${file}` !== record) {
        on.set(`${dir}/rows/${file}`, "the record of another row of the folder");
      }
    }
    for (const name of await waitingNamesIn(dir, row)) {
      on.set(name, "the name record of a row that waits for its launch");
    }
  }
  return on;
}

/** Whether a stop of one of the row's launches was begun before: its mark is there, whatever it says. */
async function isMarked(run: Run, row: Row): Promise<boolean> {
  for (const shell of spokenOf(run, row)) {
    const mark = `${shell.connection.witness.dir}/signalled/${shell.token ?? ""}`;
    if (shell.token !== undefined && (await Bun.file(mark).exists())) {
      return true;
    }
  }
  return false;
}

/**
 * Why a Stop of `row` asked by a start of `lineage` may signal nothing: what on its way is unknown or unproven now.
 * Empty when the row's invocation, its evidence and the asker's word are all as they were written.
 */
async function reasonsFor(run: Run, row: Row, lineage: number): Promise<readonly string[]> {
  const reasons: string[] = [];
  if (run.contested.has(row.id)) {
    reasons.push("a row id two folders record");
  }
  if (lineage !== row.lineage) {
    reasons.push("a start that was given no usable word for the row's session");
  }
  const on = await evidenceOf(run, row);
  for (const made of run.faults) {
    const what = on.get(made.fault.path);
    if (what !== undefined && (isBinding(run, made) || (await isInForce(made.fault)))) {
      reasons.push(what);
    }
  }
  if (await isMarked(run, row)) {
    reasons.push("a stop of the launch begun before");
  }
  return reasons;
}

async function pressOf(run: Run, row: Row, lineage: number): Promise<Press> {
  const press: Press = {
    step: run.step,
    row,
    reasons: await reasonsFor(run, row, lineage),
    allowed: stoppableBy(run, row.use),
    answer: "refused",
    words: "",
    ended: [],
    before: await rowTexts(run),
  };
  run.presses.push(press);
  run.pressing = press;
  return press;
}

function answerOf(reply: JsonRecord | undefined): { readonly answer: Answer; readonly words: string } {
  const response = recordField(reply, "response");
  if (response?.subtype === "success") {
    return { answer: "success", words: "success" };
  }
  const words = stringField(response, "error") ?? "";
  if (words.includes("no longer running")) {
    return { answer: "gone", words };
  }
  if (words.includes("no running task")) {
    return { answer: "absent", words };
  }
  return { answer: "refused", words };
}

async function pressStop(run: Run, index: number): Promise<void> {
  const row = run.rows[index];
  if (row === undefined) {
    skipped(run, "there is no such row");
    return;
  }
  const desk = deskOf(run);
  const press = await pressOf(run, row, desk.lineage);
  const said = answerOf(await desk.desk.stop(row.id, `stop-${run.step}`));
  press.answer = said.answer;
  press.words = said.words;
  await settled(run);
  await Bun.sleep(LISTEN_MS);
  await settled(run);
}

async function exitCommand(run: Run, index: number): Promise<void> {
  const shell = run.shells[index];
  if (shell === undefined || !isRunning(shell.child)) {
    skipped(run, "there is no such running command");
    return;
  }
  shell.isEndedByRun = true;
  signalOwnGroup(run.host, shell.child.pid, "SIGKILL");
  await shell.child.exited;
  await Bun.sleep(LISTEN_MS);
}

/** A translator of the main conversation, a process of its own, dies in the middle of the row's Stop. */
async function crashTranslator(run: Run, op: Extract<ModelOp, { kind: "crash" }>): Promise<void> {
  const row = run.rows[op.row];
  if (row === undefined) {
    skipped(run, "there is no such row");
    return;
  }
  if (openConnection(run) !== undefined) {
    await loseAgent(run);
  }
  const press = await pressOf(run, row, MAIN);
  const { stage } = run;
  stage.letGo();
  // A lease just given back can be refused while a forked child still has a copy of it: it is waited out first.
  await stage.freed();
  const session = { id: run.chain, launcher: stage.launcher };
  const other = translatorProcessIn(stage.root, { ends: stage.started, session });
  await other.takeOver({ resumeId: run.chain, succeeds: undefined, launcher: stage.launcher }, 0);
  try {
    await other.dieStopping(row.id, op.at);
    press.answer = "died";
    press.words = `the translator died ${op.at}`;
  } catch (error: unknown) {
    // A stop that reached no signal is answered, and the translator dies after it.
    press.words = String(error);
    await other.kill();
  }
  await settled(run);
  await Bun.sleep(LISTEN_MS);
  await settled(run);
  run.pressing = undefined;
  await restartTranslator(run, "resume");
  run.pressing = press;
}

export { answerOf, crashTranslator, exitCommand, pressStop };
