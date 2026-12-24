import type { LiveSession } from "./acp-open.service.ts";
import type { ExternalTaskCompletion } from "./acp-turn-tasks.service.ts";
import {
  isOneShotTimer,
  type WakeupMessageStep,
  type WakeupReport,
  wakeupReportOf,
} from "./acp-wakeup-message.policy.ts";

/*
 * What `agy`'s `[Message]`s do to the task rows of one connection (`acp-wakeup.service.ts`). A report changes the row
 * its name is bound to and no other, once:
 * - a task's end is drawn for the row of that name. Read again, it is a repeat and draws nothing; read before the
 *   task is known here, it is kept and drawn when the task of that name appears, so the order `agy` wrote two
 *   steps in never costs a task its own outcome;
 * - a note from a task whose end was drawn is a repeat too: an ended row is never drawn as running again;
 * - a one-shot timer says one thing, its prompt, when it fires, and has no banner for it. The message of a task that
 *   is such a timer is therefore that timer's end, and only its own: the same words from any other name are that
 *   name's. A recurring schedule's messages are its progress, as a command's nudges are. Which a task is, its
 *   `schedule` call's own arguments say (`drawer.scheduleKindOf`); `agy`'s description of the task is read only for a
 *   task no call is known for;
 * - an end read of a subagent a Desktop stop was made of ends nothing. `agy` sends a subagent's report when it has
 *   finished and when it asks for guidance, and nothing tells the two apart, so after a stop only the driver says the
 *   subagent ended (`acp-turn-stop.service.ts`). What it said is drawn as its word, and the row stays;
 * - a report of a name that identifies no one invocation of this connection (`acp-wakeup-quarantine.service.ts`)
 *   is set aside before any of the above: it is drawn on no row, ends none, and is kept for no later task;
 * - a report whose name no row answers to changes nothing. It is told to the log by its step, the connection it was
 *   read on and its kind, with nothing of what it said.
 */

/** Reports kept for tasks not known yet, of each kind. More than these were never anyone's: the oldest is let go. */
const HELD_LIMIT = 64;

interface TaskReports {
  /**
   * The live connection the names below belong to, by its own number (`AgyConnection.generation`); none when it
   * gives none. Each connection has rows of its own, and reads its ends anew.
   */
  generation: string | undefined;
  /** Names whose end was drawn on this connection. */
  readonly ended: Set<string>;
  /** Ends read before their task was known here, by the task's name. */
  readonly held: Map<string, ExternalTaskCompletion>;
  /** Tasks that are one-shot timers, still to fire. */
  readonly timers: Set<string>;
  /** What a task not known here yet first said that is not its end: a timer's firing, if a timer it proves to be. */
  readonly noted: Map<string, string>;
}

type ReportResult = "drawn" | "repeat" | "held" | "unbound" | "unconfirmed" | "unrecognized" | "quarantined";

interface ReportEdges {
  readonly drawer: LiveSession["drawer"];
  /**
   * Whether what is said of a task name is set aside (`acp-wakeup-quarantine.service.ts`): the name identifies no
   * one invocation of the connection, so the report changes no row and is kept for no task.
   */
  readonly isSetAside?: ((name: string) => boolean) | undefined;
  log(line: string): void;
}

function createTaskReports(): TaskReports {
  return { generation: undefined, ended: new Set(), held: new Map(), timers: new Set(), noted: new Map() };
}

/** A new connection has its own rows: what was drawn or kept for the last one says nothing of them. */
function beginReportGeneration(reports: TaskReports, generation: string | undefined): void {
  reports.generation = generation;
  reports.ended.clear();
  reports.held.clear();
  reports.timers.clear();
  reports.noted.clear();
}

/** Keeps the first thing read of a name: a later one for the same name is a repeat of it. */
function keepFirst<Kept>(kept: Map<string, Kept>, name: string, value: Kept): void {
  if (kept.has(name)) {
    return;
  }
  kept.set(name, value);
  const [oldest] = kept.keys();
  if (kept.size > HELD_LIMIT && oldest !== undefined) {
    kept.delete(oldest);
  }
}

function drawEnd(
  reports: TaskReports,
  drawer: ReportEdges["drawer"],
  end: { readonly name: string; readonly completion: ExternalTaskCompletion },
): boolean {
  if (!drawer.completeExternalTask(end.name, end.completion)) {
    return false;
  }
  reports.ended.add(end.name);
  reports.held.delete(end.name);
  reports.timers.delete(end.name);
  reports.noted.delete(end.name);
  return true;
}

/** What a step reports here: the message a one-shot timer sends is its firing, which is that timer's end. */
function reportOf(reports: TaskReports, step: WakeupMessageStep): WakeupReport {
  const report = wakeupReportOf(step);
  if (report.kind === "progress" && reports.timers.has(report.name)) {
    return { kind: "exit", name: report.name, outcome: "completed" };
  }
  return report;
}

function applyReport(
  reports: TaskReports,
  edges: ReportEdges,
  options: { readonly report: WakeupReport; readonly summary: string },
): ReportResult {
  const { report, summary } = options;
  const { drawer } = edges;
  if (report.kind === "unrecognized") {
    return "unrecognized";
  }
  if (edges.isSetAside?.(report.name) === true) {
    // Whose the report is comes first: one that identifies no invocation here draws nothing and is not kept.
    return "quarantined";
  }
  if (reports.ended.has(report.name)) {
    return "repeat";
  }
  if (report.kind === "progress") {
    if (drawer.progressExternalTask(report.name, summary)) {
      return "drawn";
    }
    keepFirst(reports.noted, report.name, summary);
    return "unbound";
  }
  if (drawer.isStopUnconfirmed(report.name)) {
    drawer.progressExternalTask(report.name, summary);
    return "unconfirmed";
  }
  const completion: ExternalTaskCompletion = { status: report.outcome, summary };
  if (drawEnd(reports, drawer, { name: report.name, completion })) {
    return "drawn";
  }
  if (report.kind === "report") {
    return "unbound";
  }
  keepFirst(reports.held, report.name, completion);
  return "held";
}

function kindOf(report: WakeupReport): string {
  if (report.kind === "exit" || report.kind === "report") {
    return `${report.kind}:${report.outcome}`;
  }
  return report.kind;
}

/**
 * Draws what a `[Message]` reports on the row it names, tells the log of one that changed no task, and says what
 * came of it.
 */
function noteTaskReport(reports: TaskReports, edges: ReportEdges, step: WakeupMessageStep): ReportResult {
  const report = reportOf(reports, step);
  const result = applyReport(reports, edges, { report, summary: step.summary });
  if (result === "drawn" || result === "repeat") {
    return result;
  }
  let request = "unnumbered";
  if (step.stepIndex !== undefined) {
    request = `step-${step.stepIndex}`;
  }
  edges.log(
    `seatd-pipe: an agy message changed no task (request=${request} generation=${reports.generation ?? "unknown"} kind=${kindOf(report)} result=${result})`,
  );
  return result;
}

/**
 * Whether the task is a one-shot timer. Its `schedule` call's own arguments say so when that call is known. A task
 * tied to a call of another kind, or whose launch was witnessed, is none, whatever it is described as. Only for a
 * task no call is known for is `agy`'s description of it read.
 */
function isTimerTask(
  drawer: ReportEdges["drawer"],
  task: { readonly name: string; readonly description: string | undefined },
): boolean {
  const kind = drawer.scheduleKindOf(task.name);
  if (kind !== undefined) {
    return kind === "timer";
  }
  return drawer.callOfTask(task.name) === undefined && isOneShotTimer(task.description);
}

/**
 * The task of this name is known now. An end `agy` reported before it was is drawn for it. A one-shot timer is
 * remembered as one, and has fired already if its message was read before it was known.
 */
function noteTaskBegan(
  reports: TaskReports,
  drawer: ReportEdges["drawer"],
  task: { readonly name: string; readonly description: string | undefined },
): void {
  const { name } = task;
  if (reports.ended.has(name)) {
    return;
  }
  const fired = reports.noted.get(name);
  reports.noted.delete(name);
  const completion = reports.held.get(name);
  if (completion !== undefined) {
    drawEnd(reports, drawer, { name, completion });
    return;
  }
  if (!isTimerTask(drawer, task)) {
    return;
  }
  if (fired === undefined) {
    reports.timers.add(name);
    return;
  }
  drawEnd(reports, drawer, { name, completion: { status: "completed", summary: fired } });
}

export type { ReportResult, TaskReports };
export { beginReportGeneration, createTaskReports, noteTaskBegan, noteTaskReport };
