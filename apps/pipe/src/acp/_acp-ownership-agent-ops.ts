import { updateOf } from "./_acp-fake-connection.ts";
import type { Killer } from "./_acp-owned-processes.ts";
import { drawnCall, type StartKind } from "./_acp-ownership-agent.ts";
import type { Call } from "./_acp-ownership-model-ops.ts";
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
  skipped,
  type Use,
} from "./_acp-ownership-run.ts";
import type { Stage } from "./_acp-ownership-stage.ts";
import { awaited, turnsOver } from "./_acp-ownership-waits.ts";
import { OPEN_CALL } from "./_acp-reconnect-scene.ts";
import type { AgyNews } from "./acp.types.ts";

/*
 * What `agy`, Desktop and a launcher do in a run of the ownership model (`_acp-ownership-model.ts`): a call drawn,
 * the agent lost, the conversation gone on, and the translator started again. Each waits for what it needs of the
 * session until it has come, however long the machine takes, and goes on without it only when it can no longer come
 * (`_acp-ownership-waits.ts`).
 */

/** How many of the last lines Desktop was told a failure to close quotes. */
const TOLD_LAST = 4;
const SESSION_DIGITS = 12;
/** `agy` begins its reply. */
const SPOKE: AgyNews = updateOf({
  sessionUpdate: "agent_message_chunk",
  content: { type: "text", text: "On it." },
});

function sessionIdOf(n: number): string {
  return `0b6a2f4e-5d1c-4e7a-9a3b-${String(n).padStart(SESSION_DIGITS, "0")}`;
}

/**
 * Desktop speaks to the newest session, and the connection that session opens for it is taken up, with the use of
 * the call the prompt is left open on. Both are waited for until they come: they cannot only when the session, or the
 * turn Desktop began, has ended with neither.
 */
async function spoken(run: Run, text: string): Promise<void> {
  const desk = deskOf(run);
  const known = desk.desk.witnesses.length;
  const turns = turnsOver(desk);
  const given = await run.stage.messagesGiven();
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
  const made = { witness, desk, isOpen: true, isTurnOpen: true, hasAgy: true };
  const connection: Connection = { n: run.connections.length, ...made };
  run.connections.push(connection);
  const reached = { what: "the prompt to reach agy", cannot };
  if (!(await awaited(run, { ...reached, has: async () => (await run.stage.messagesGiven()) > given }))) {
    skipped(run, "the prompt never reached agy");
    return;
  }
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
  run.stage.agySays(drawnCall(OPEN_CALL));
  const shown = { what: "the row of the call the prompt is left open on", cannot };
  await awaited(run, { ...shown, has: () => isRowShown(run, desk, OPEN_CALL) });
  collect(run);
}

/** Whether the connection's `agy` is gone: its hook went with it, and nothing it would say will come. */
async function isClosed(connection: Connection): Promise<boolean> {
  return !(await Bun.file(`${connection.witness.dir}/.agents/hooks.json`).exists());
}

/** `agy` tells `news` on the connection, and the session has taken it in when this settles. */
async function agySaid(run: Run, connection: Connection, news: AgyNews): Promise<void> {
  const has = run.stage.agySays(news);
  const what = "the session to take in what agy said";
  const cannot = async (): Promise<boolean> => connection.desk.desk.isOver() || (await isClosed(connection));
  await awaited(run, { what, has, cannot });
}

/** Whether the use is over for `agy`, which may then use its call's id again: answered, or its turn ended over it. */
function isOverForAgent(use: Use): boolean {
  return use.isAnswered || use.isCutOff;
}

/** The open connection while an `agy` runs on it: one a Stop ended asks no hook and says nothing more. */
function speakingConnection(run: Run): Connection | undefined {
  const connection = openConnection(run);
  if (connection?.hasAgy === true) {
    return connection;
  }
  return undefined;
}

async function openUse(run: Run, call: Call): Promise<void> {
  const connection = speakingConnection(run);
  const callId = CALL_IDS[call];
  if (connection === undefined) {
    skipped(run, "no agy runs");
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
  await agySaid(run, connection, drawnCall(callId));
}

/** A use `agy` draws takes the oldest launch under its id that has lost its own. */
function adoptAwaited(run: Run, use: Use): void {
  const oldest = run.shells.find(
    (shell) => shell.isAwaited && shell.connection === use.connection && shell.callId === use.callId,
  );
  if (oldest !== undefined) {
    oldest.use = use;
    oldest.isAwaited = false;
  }
}

/**
 * Desktop says `text` on the open connection. Whether an `agy` was given it: not once the session or its `agy` is
 * gone.
 */
async function reachesAgy(run: Run, connection: Connection, text: string): Promise<boolean> {
  const { desk } = connection.desk;
  const given = await run.stage.messagesGiven();
  desk.say(text);
  return await awaited(run, {
    what: "Desktop's next prompt to reach agy",
    has: async () => (await run.stage.messagesGiven()) > given,
    cannot: async () => desk.isOver() || (await isClosed(connection)),
  });
}

async function loseAgent(run: Run): Promise<void> {
  const connection = openConnection(run);
  if (connection === undefined) {
    skipped(run, "no connection is open");
    return;
  }
  if (!connection.hasAgy) {
    if (!(await reachesAgy(run, connection, "next"))) {
      throw new Error("the prompt that starts the agy to be lost never reached it");
    }
    // Lost with nothing said, it would have its prompt given again to an `agy` the session opens in its place.
    await agySaid(run, connection, SPOKE);
  }
  run.stage.crashAgy();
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
    announced: undefined,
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
  agySaid,
  isClosed,
  isOverForAgent,
  loseAgent,
  openUse,
  reachesAgy,
  reopenAgent,
  restartTranslator,
  speakingConnection,
  startRun,
};
