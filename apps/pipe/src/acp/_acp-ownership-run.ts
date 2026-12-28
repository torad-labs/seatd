import type { Killer } from "./_acp-owned-processes.ts";
import type { Desk } from "./_acp-ownership-desk.ts";
import type { Fault } from "./_acp-ownership-evidence.ts";
import type { Call, Step } from "./_acp-ownership-model-ops.ts";
import type { Stage } from "./_acp-ownership-stage.ts";
import { CONVERSATION, OPEN_CALL } from "./_acp-reconnect-scene.ts";
import type { Launched } from "./_acp-reconnect-shells.ts";
import { shownRowsIn } from "./_acp-task-rows.ts";
import type { JsonRecord } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";
import type { LaunchWitness } from "./acp-launch-witness.adapter.ts";

/*
 * One run of the generated ownership model (`_acp-ownership-model.ts`): what the run has made, and beside it what is
 * true of it, which nothing under test is asked for:
 *
 * - which use of a call id (an invocation) each command was launched for, by which use the hook was asked about;
 * - which invocation each row Desktop was shown is of, by which of `agy`'s words made the session show it;
 * - which evidence a test damaged, and which Stops were pressed with what unknown on their way.
 */

const CALL_IDS: Readonly<Record<Call, string>> = { b: OPEN_CALL, other: "call-other" };

/** The lineage of the conversation the run began; a start with no usable word begins another, of its own. */
const MAIN = 0;

interface DeskState {
  readonly n: number;
  readonly desk: Desk;
  /** The conversation this start may speak for. */
  readonly lineage: number;
  /** How many of the lines Desktop was told the run has read. */
  read: number;
}

interface Connection {
  readonly n: number;
  readonly witness: LaunchWitness;
  readonly desk: DeskState;
  isOpen: boolean;
  /** `agy` holds a turn open on it: Desktop's prompt has not been answered. */
  isTurnOpen: boolean;
  /** An `agy` runs on it. An interrupt ends that process, and Desktop's next prompt starts another. */
  hasAgy: boolean;
}

/** One use of a call id on one connection: an invocation. */
interface Use {
  readonly n: number;
  readonly callId: string;
  readonly connection: Connection;
  /** `agy` has answered it: as done or failed, or as left running as a task. */
  isAnswered: boolean;
  /** Its turn ended over it while it was open: the call is over for `agy`, which may use its id again. */
  isCutOff: boolean;
  /** The step whose task it was left running as, when it was. */
  leftAt: Step | undefined;
}

/** What the hook was asked of a call, and by which use of its id. */
interface Asked {
  readonly connection: Connection;
  readonly callId: string;
  readonly step: Step;
  /** The launch the witness recorded for it, when it recorded one. */
  readonly token: string | undefined;
  /** The invocation it is of; none once `agy` named another launch as that invocation's own. */
  use: Use | undefined;
  /**
   * The use before it, when that one was left running at this same step, as only the generator has it: nothing then
   * tells the launch of the one from the other's, so a Stop of either's row may end it.
   */
  readonly maybe: Use | undefined;
  /** Where the command counts the stop signals it takes and runs on through; none for one a stop signal ends. */
  readonly counted: string | undefined;
}

/** A command a real shell runs, and the invocation it was launched for. */
interface Shell extends Asked {
  readonly n: number;
  readonly child: Launched;
  /** It has lost its invocation, and is the next one's of its call id. */
  isAwaited: boolean;
  /** How many stop signals it has counted, and how many of those the run has judged. */
  terms: number;
  judged: number;
  /** The run ended it itself, as a command that exits on its own. */
  isEndedByRun: boolean;
  /** Its end was seen and judged. */
  isAccounted: boolean;
}

interface Row {
  readonly n: number;
  readonly id: string;
  readonly toolUseId: string;
  /** A call's own row, the row of the task `agy` made of it, or a row another writer recorded. */
  readonly face: "call" | "task" | "claim";
  /** The invocation it is of; none for a row no word of `agy`'s made. */
  readonly use: Use | undefined;
  /** The command a recorded claim is laid to. */
  readonly claimed: Shell | undefined;
  readonly connection: Connection | undefined;
  readonly lineage: number;
  /** Desktop was told the row is over, and has not been shown it again since. */
  isToldOver: boolean;
}

/** What a Stop came to; `gone` when the command no longer runs, `absent` when there is no such task. */
type Answer = "stopped" | "gone" | "refused" | "absent" | "died";

/** One Stop of a row: Desktop's, or the one a translator died in. */
interface Press {
  readonly step: number;
  readonly row: Row;
  /** Why this Stop may signal nothing, by what was unknown or unproven when it was pressed; empty when nothing was. */
  readonly reasons: readonly string[];
  /** The commands of the invocation the row is of. */
  readonly allowed: readonly Shell[];
  answer: Answer;
  words: string;
  /** The commands of `allowed` this Stop's signal ended. */
  readonly ended: Shell[];
  /** What every row's record said when the Stop was pressed, by its path. */
  readonly before: ReadonlyMap<string, string>;
}

/** What a change of the host's answer for the launcher came to, while the launcher itself never changed. */
interface Closure {
  /** Whether the host answered for another process in the launcher's place, which is a launcher that is gone. */
  readonly isReplaced: boolean;
  /** Whether the session was closed. */
  readonly isClosed: boolean;
  /** How many agents that lived before have ended since. */
  readonly ended: number;
}

interface Run {
  readonly stage: Stage;
  /** The host, for the signals the run itself sends: a group ended as one that exits, and signal 0. */
  readonly host: Killer;
  readonly desks: DeskState[];
  readonly connections: Connection[];
  readonly uses: Use[];
  readonly shells: Shell[];
  /** What the hook answered last for `agy` to run, until a shell runs it. */
  announced: (Asked & { readonly line: string }) | undefined;
  readonly rows: Row[];
  /** Row ids more than one folder records. */
  readonly contested: Set<string>;
  /**
   * The faults made and not undone, each with the desk that was Desktop's when it was made. A sticky one was made
   * under a translator at work: whatever the record says since, what it said then was never read.
   */
  readonly faults: { readonly fault: Fault; readonly desk: number; readonly isSticky?: boolean }[];
  readonly presses: Press[];
  /** What became of the run's sessions when the host's answer for the launcher changed, not yet judged. */
  readonly closures: Closure[];
  /** What the run could not do where it was, and what it saw that no invariant is about. */
  readonly notes: string[];
  /** The session the main conversation is in now. */
  chain: string;
  sessions: number;
  strays: number;
  step: number;
  /** The invocation whose word the session is now answering: a row first shown meanwhile is of it. */
  attributing: Use | undefined;
  /** The Stop of the operation now being done. */
  pressing: Press | undefined;
}

function taskOf(step: Step): string {
  return `${CONVERSATION}/task-${step}`;
}

function deskOf(run: Run): DeskState {
  const desk = run.desks.at(-1);
  if (desk === undefined) {
    throw new Error("the run has no session");
  }
  return desk;
}

/**
 * Whether a fault made under a translator at work binds the translator that is Desktop's now: it is the one that
 * read the record before it changed, and to it what the record said at the change was never read.
 */
function isBinding(run: Run, made: Run["faults"][number]): boolean {
  return made.isSticky === true && made.desk === deskOf(run).n;
}

/** The connection that is open now, if one is. */
function openConnection(run: Run): Connection | undefined {
  const connection = run.connections.at(-1);
  if (connection?.isOpen === true && connection.desk === deskOf(run)) {
    return connection;
  }
  return undefined;
}

function skipped(run: Run, why: string): void {
  run.notes.push(`step ${run.step}: nothing done, ${why}`);
}

/** Whether Desktop was shown a row the run does not know yet, for a tool use named `named` or a later face of it. */
function isRowShown(run: Run, desk: DeskState, named: string): boolean {
  return shownRowsIn(desk.desk.emitted).some(
    (shown) => shown.name.startsWith(named) && !run.rows.some((row) => row.id === shown.rowId),
  );
}

/** What Desktop's row `id` is known by: the task `agy` left of a call, else the tool use the row is under. */
function nameShown(desk: DeskState, id: string): string {
  return shownRowsIn(desk.desk.emitted).find((shown) => shown.rowId === id)?.name ?? "";
}

/** The newest use of the call id on the connection. */
function newestUse(run: Run, connection: Connection, callId: string): Use | undefined {
  return run.uses.findLast((use) => use.connection === connection && use.callId === callId);
}

/** The commands a Stop of a row of `use` may end: its own, and any that may equally be its own. */
function stoppableBy(run: Run, use: Use | undefined): readonly Shell[] {
  if (use === undefined) {
    return [];
  }
  return run.shells.filter((shell) => shell.use === use || shell.maybe === use);
}

function shellsOf(run: Run, use: Use | undefined): readonly Shell[] {
  if (use === undefined) {
    return [];
  }
  return run.shells.filter((shell) => shell.use === use);
}

/** The commands a row speaks of: its invocation's, or the one a recorded claim is laid to. */
function spokenOf(run: Run, row: Row): readonly Shell[] {
  if (row.claimed !== undefined) {
    return [row.claimed];
  }
  return shellsOf(run, row.use);
}

function rowRecordOf(row: Row): string | undefined {
  if (row.connection === undefined) {
    return undefined;
  }
  return `${row.connection.witness.dir}/rows/${row.id}.json`;
}

/** A row Desktop was first shown, taken as the answering use's when it is shown under that use's own name. */
function rowShownBy(
  run: Run,
  desk: DeskState,
  shown: { readonly id: string; readonly toolUseId: string },
): Row {
  const { id, toolUseId } = shown;
  let face: Row["face"] = "call";
  if (toolUseId.includes("/")) {
    face = "task";
  }
  let use: Use | undefined;
  const answering = run.attributing;
  if (desk === deskOf(run) && (face === "task" || toolUseId.startsWith(answering?.callId ?? " "))) {
    use = answering;
  }
  const made = { toolUseId, face, use, claimed: undefined, connection: use?.connection };
  return { n: run.rows.length, id, lineage: desk.lineage, isToldOver: false, ...made };
}

/** What a line says of a row: one first shown is taken in, one told its end is over until it is shown again. */
function takeIn(run: Run, desk: DeskState, line: JsonRecord): void {
  const id = stringField(line, "task_id");
  const known = run.rows.find((row) => row.id === id);
  if (line.subtype === "task_started" && id !== undefined && known === undefined) {
    run.rows.push(rowShownBy(run, desk, { id, toolUseId: nameShown(desk, id) }));
  } else if (known !== undefined && line.subtype === "task_started") {
    known.isToldOver = false;
  } else if (known !== undefined && line.subtype === "task_notification") {
    known.isToldOver = true;
  }
}

/** Reads what Desktop was told since the run last looked, and takes in each row it was first shown. */
function collect(run: Run): readonly JsonRecord[] {
  const fresh: JsonRecord[] = [];
  for (const desk of run.desks) {
    for (const line of desk.desk.emitted.slice(desk.read)) {
      fresh.push(line);
      takeIn(run, desk, line);
    }
    desk.read = desk.desk.emitted.length;
  }
  return fresh;
}

export type { Answer, Closure, Connection, DeskState, Press, Row, Run, Shell, Use };
export {
  CALL_IDS,
  collect,
  deskOf,
  isBinding,
  isRowShown,
  MAIN,
  newestUse,
  openConnection,
  rowRecordOf,
  shellsOf,
  skipped,
  spokenOf,
  stoppableBy,
  taskOf,
};
