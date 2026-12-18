import { announcedCommand, commandCall, waitReady } from "./_acp-launch-witness-scene.ts";
import type { Killer } from "./_acp-owned-processes.ts";
import { countingCommand, drawnCall, SERVE, type StartKind } from "./_acp-ownership-agent.ts";
import { namesIn } from "./_acp-ownership-evidence.ts";
import type { Call, ModelOp } from "./_acp-ownership-model-ops.ts";
import {
  CALL_IDS,
  type Connection,
  collect,
  type DeskState,
  deskOf,
  isRowShown,
  MAIN,
  newestUse,
  openConnection,
  type Run,
  sessionIdOf,
  skipped,
  type Use,
} from "./_acp-ownership-run.ts";
import type { Stage } from "./_acp-ownership-stage.ts";
import { awaited, turnsOver } from "./_acp-ownership-waits.ts";
import { CONVERSATION, OPEN_CALL } from "./_acp-reconnect-scene.ts";
import { type Launched, startedUnder } from "./_acp-reconnect-shells.ts";
import type { JsonRecord } from "./acp.types.ts";

/*
 * What `agy`, Desktop and a launcher do in a run of the ownership model (`_acp-ownership-model.ts`): a call drawn,
 * a launch announced by the real hook and run by a real shell, a call answered, the agent lost, the conversation
 * gone on, and the translator started again. Each waits for what it needs of the session until it has come, however
 * long the machine takes, and goes on without it only when it can no longer come (`_acp-ownership-waits.ts`).
 */

/** How many of the last lines Desktop was told a failure to close quotes. */
const TOLD_LAST = 4;

/**
 * Desktop speaks to the newest session, and the connection that session opens for it is taken up, with the use of
 * the call the prompt is left open on. Both are waited for until they come: they cannot only when the session, or the
 * turn Desktop began, has ended with neither.
 */
async function spoken(run: Run, text: string): Promise<void> {
  const desk = deskOf(run);
  const known = desk.desk.witnesses.length;
  const turns = turnsOver(desk);
  const cannot = (): boolean => desk.desk.isOver() || turnsOver(desk) > turns;
  desk.desk.say(text);
  const opened = { what: `the connection of the session Desktop said "${text}" to`, cannot };
  if (!(await awaited(run, { ...opened, has: () => desk.desk.witnesses.length > known }))) {
    skipped(run, "the session opened no connection");
    return;
  }
  const witness = desk.desk.witnesses.at(-1);
  if (witness === undefined) {
    throw new Error("the connection has no witness");
  }
  const made = { witness, desk, isOpen: true, isTurnOpen: true };
  const connection: Connection = { n: run.connections.length, ...made };
  run.connections.push(connection);
  const use: Use = {
    n: run.uses.length,
    callId: OPEN_CALL,
    connection,
    isAnswered: false,
    isCutOff: false,
    leftAt: undefined,
  };
  run.uses.push(use);
  run.attributing = use;
  const shown = { what: "the row of the call the prompt is left open on", cannot };
  await awaited(run, { ...shown, has: () => isRowShown(run, desk, OPEN_CALL) });
  collect(run);
}

/** Whether the connection's `agy` is gone: its hook went with it, and nothing it would say will come. */
async function isClosed(connection: Connection): Promise<boolean> {
  return !(await Bun.file(`${connection.witness.dir}/.agents/hooks.json`).exists());
}

/** `agy` says `update` on the connection, and the translator has taken it in when this settles. */
async function agentSaid(run: Run, connection: Connection, update: JsonRecord): Promise<void> {
  const has = await run.stage.agentSays(update);
  const what = "the translator to take in what the agent said";
  const cannot = async (): Promise<boolean> => connection.desk.desk.isOver() || (await isClosed(connection));
  await awaited(run, { what, has, cannot });
}

/** Whether the use is over for `agy`, which may then use its call's id again: answered, or its turn ended over it. */
function isOverForAgent(use: Use): boolean {
  return use.isAnswered || use.isCutOff;
}

async function openUse(run: Run, call: Call): Promise<void> {
  const connection = openConnection(run);
  const callId = CALL_IDS[call];
  if (connection === undefined) {
    skipped(run, "no connection is open");
    return;
  }
  const newest = newestUse(run, connection, callId);
  if (newest !== undefined && !isOverForAgent(newest)) {
    skipped(run, "the call's use is still open");
    return;
  }
  const opened = { callId, connection, isAnswered: false, isCutOff: false, leftAt: undefined };
  const use: Use = { n: run.uses.length, ...opened };
  run.uses.push(use);
  adoptAwaited(run, use);
  run.attributing = use;
  await agentSaid(run, connection, drawnCall(callId));
}

/** The launch the witness recorded since `before`, when it recorded exactly one. */
async function recordedSince(dir: string, before: readonly string[]): Promise<string | undefined> {
  const named = await namesIn(`${dir}/launches`);
  const made = named.filter((name) => !(before.includes(name) || name.includes(".")));
  if (made.length === 1) {
    return made[0];
  }
  return undefined;
}

/**
 * Whether the hook's word is of a use `agy` has not drawn yet. Within a session `agy` gives an id to one invocation,
 * so a launch under an id whose newest use it has answered is the next use's, whenever the hook was asked: only a
 * named sequence lays it to the answered use, as a launch that came late. One call is one command launch, so a use
 * that has its launch takes no other: a second one under its id is another invocation's. A use its turn ended over
 * may still be launched: asked early the hook speaks of the next, and never of the next while a use with no launch
 * is still open.
 */
function isOfNextUse(run: Run, op: Extract<ModelOp, { kind: "witness" }>, newest: Use | undefined): boolean {
  if (newest === undefined) {
    return true;
  }
  if (newest.isAnswered) {
    return op.isLate !== true;
  }
  if (run.shells.some((shell) => shell.use === newest)) {
    return true;
  }
  return op.isEarly && newest.isCutOff;
}

/** A use `agy` draws takes the launch announced for it beforehand: the oldest one still awaited under its id. */
function adoptAwaited(run: Run, use: Use): void {
  const oldest = run.shells.find(
    (shell) => shell.isAwaited && shell.connection === use.connection && shell.callId === use.callId,
  );
  if (oldest !== undefined) {
    oldest.use = use;
    oldest.isAwaited = false;
  }
}

async function witnessLaunch(run: Run, op: Extract<ModelOp, { kind: "witness" }>): Promise<void> {
  const connection = openConnection(run);
  if (connection === undefined) {
    skipped(run, "no connection is open");
    return;
  }
  const callId = CALL_IDS[op.call];
  const { dir } = connection.witness;
  const before = await namesIn(`${dir}/launches`);
  let child: Launched;
  let command = SERVE;
  let counted: string | undefined;
  if (op.isStubborn === true) {
    counted = `${run.stage.root}/terms.${run.shells.length}`;
    command = countingCommand(counted);
  }
  try {
    const call = { ...commandCall(callId, command, CONVERSATION), stepIdx: op.step };
    child = startedUnder(connection.witness, run.stage.started, {
      command: await announcedCommand(connection.witness, call),
    });
    await waitReady(child);
  } catch (error: unknown) {
    skipped(run, `the hook or the shell failed (${String(error)})`);
    return;
  }
  const newest = newestUse(run, connection, callId);
  const isAwaited = isOfNextUse(run, op, newest);
  let use: Use | undefined;
  if (!isAwaited) {
    use = newest;
  }
  const token = await recordedSince(dir, before);
  let maybe: Use | undefined;
  if (isAwaited && newest?.leftAt === op.step) {
    maybe = newest;
  }
  const made = { child, connection, callId, step: op.step, token, use, maybe, isAwaited, counted };
  const seen = { terms: 0, judged: 0, isEndedByRun: false, isAccounted: false };
  run.shells.push({ n: run.shells.length, ...made, ...seen });
}

async function loseAgent(run: Run): Promise<void> {
  const connection = openConnection(run);
  if (connection === undefined) {
    skipped(run, "no connection is open");
    return;
  }
  run.stage.crashAgent();
  if (
    !(await awaited(run, { what: "the lost agent's connection to close", has: () => isClosed(connection) }))
  ) {
    const told = connection.desk.desk.emitted.slice(-TOLD_LAST).map((line) => JSON.stringify(line));
    throw new Error(
      `the connection of an agent that died never closed; Desktop was last told ${told.join(" ")}`,
    );
  }
  connection.isOpen = false;
}

async function reopenAgent(run: Run): Promise<void> {
  if (openConnection(run) !== undefined) {
    skipped(run, "a connection is open");
    return;
  }
  await spoken(run, "go on");
}

/** The translator ends and its launcher starts another as `start` says; Desktop then speaks to its session. */
async function restartTranslator(run: Run, start: StartKind): Promise<void> {
  if (openConnection(run) !== undefined) {
    await loseAgent(run);
  }
  run.sessions += 1;
  const session = sessionIdOf(run.sessions);
  const translator = run.stage.startedFrom(run.stage.argvOf(start, { session, earlier: run.chain }));
  await run.stage.takenOver(translator);
  let lineage = MAIN;
  if (start === "succeed") {
    run.chain = session;
  } else if (start !== "resume") {
    run.strays += 1;
    lineage = run.strays;
  }
  const desk: DeskState = { n: run.desks.length, desk: await run.stage.deskOn(translator), lineage, read: 0 };
  run.desks.push(desk);
  await spoken(run, "go on");
}

/** A run begun: its first translator, started with nothing said of any before it, and Desktop's first prompt. */
async function startRun(stage: Stage, host: Killer): Promise<Run> {
  const chain = sessionIdOf(1);
  const translator = stage.startedFrom(stage.argvOf("begin", { session: chain, earlier: chain }));
  const desk: DeskState = { n: 0, desk: await stage.deskOn(translator), lineage: MAIN, read: 0 };
  const run: Run = {
    stage,
    host,
    desks: [desk],
    connections: [],
    uses: [],
    shells: [],
    rows: [],
    contested: new Set<string>(),
    faults: [],
    presses: [],
    closures: [],
    notes: [],
    chain,
    sessions: 1,
    strays: 0,
    step: 0,
    attributing: undefined,
    pressing: undefined,
  };
  await spoken(run, "first");
  if (run.connections.length === 0 || run.rows.length === 0) {
    throw new Error("the run's first connection and its call's row never came");
  }
  return run;
}

export {
  adoptAwaited,
  agentSaid,
  isClosed,
  isOverForAgent,
  loseAgent,
  openUse,
  reopenAgent,
  restartTranslator,
  startRun,
  witnessLaunch,
};
