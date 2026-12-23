import type { JsonRecord, WakeupTranscriptStep } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";
import { resultTextOf } from "./acp-result-text.policy.ts";
import forms from "./acp-wakeup-message-forms.json" with { type: "json" };

/*
 * Pure reader of `agy`'s `[Message]` lines (`SYSTEM_MESSAGE` in `transcript.jsonl`): what a message says of a task,
 * and of which one. The wording `agy` uses is data (`acp-wakeup-message-forms.json`), and nothing outside it is read
 * as an end:
 * - a task ends by its own banner, `Task id "<name>" finished | failed | was canceled`, which names it. A banner
 *   another sender quotes is that sender's words, not the task's end;
 * - whatever else a task sends (a still-running nudge, a schedule's prompt, wording this bridge has never seen) is
 *   not an end, so the task is still running as far as the message shows;
 * - a message from anything that is not a task is a conversation's report to its parent, which `agy` sends for a
 *   subagent that completed its task or needs guidance: that run is over, failed where `agy` marks it so;
 * - a subagent that ends with no word to its parent sends none: `agy` itself then says it has gone idle, naming it and
 *   what it said last, which is that conversation's report.
 * Which task a message is about is read from the names in it (`wakeupReportOf`), never from what it says.
 *
 * One kind of task ends without a banner: a one-shot timer of `agy`'s own scheduler, which sends its prompt once,
 * when it fires, and is over. The message has no wording to know it by, so it is known by who sent it: the task
 * `agy` described as a timer when it began (`isOneShotTimer`). `acp-wakeup-reports.service.ts` keeps which tasks
 * those are and ends one on its own message.
 */

const SUMMARY_LIMIT = 140;
const SENDER = new RegExp(forms.sender, "u");
const CLOSING = new RegExp(forms.closing, "u");
const TASK_NAME = new RegExp(forms.taskName, "u");
const EXIT_CODE = new RegExp(forms.taskExitCode, "u");
const FAILED_HEADER = new RegExp(forms.failureMarks.header, "iu");
const FAILED_CONTENT = new RegExp(forms.failureMarks.content, "iu");
const IDLE_SUBAGENT = new RegExp(forms.idleSubagent.content, "u");
const ONE_SHOT_TIMER = new RegExp(forms.oneShotTimer, "u");
// agy can truncate the nested status before its closing brace. The CLI writes the match first.
const WAIT_RESULT =
  /Command output:\s*[^\n{]*\{"ok":true,"command":"wait","result":\{"seat":"(?<seat>[\w.:-]+)","matched":"(?<state>idle|working|waiting|dead)"/u;

type WakeupMessageStep = Extract<WakeupTranscriptStep, { readonly kind: "wakeup_message" }>;
type TaskEnd = "completed" | "failed" | "stopped";

const TASK_EXITS: readonly (readonly [TaskEnd, RegExp])[] = [
  ["stopped", new RegExp(forms.taskExits.stopped, "u")],
  ["failed", new RegExp(forms.taskExits.failed, "u")],
  ["completed", new RegExp(forms.taskExits.completed, "u")],
];

/** What a `[Message]` reports, and the one name it reports it of. */
type WakeupReport =
  /** A task's own banner of its end. */
  | { readonly kind: "exit"; readonly name: string; readonly outcome: TaskEnd }
  /** A task's note that is not its end. */
  | { readonly kind: "progress"; readonly name: string }
  /** A conversation's report to its parent: the end of that subagent's run. */
  | { readonly kind: "report"; readonly name: string; readonly outcome: TaskEnd }
  /** Nothing in it says which task it is about, or what became of one. */
  | { readonly kind: "unrecognized" };

function clipText(text: string): string {
  const collapsed = text.replace(/\s+/gu, " ").trim();
  if (collapsed.length <= SUMMARY_LIMIT) {
    return collapsed;
  }
  return `${collapsed.slice(0, SUMMARY_LIMIT - 1)}…`;
}

function namedExitOf(body: string): { readonly taskId: string; readonly outcome: TaskEnd } | undefined {
  for (const [outcome, form] of TASK_EXITS) {
    const taskId = form.exec(body)?.groups?.taskId;
    if (taskId !== undefined) {
      return { taskId, outcome };
    }
  }
  return undefined;
}

function isMarkedFailed(content: string, body: string): boolean {
  return FAILED_HEADER.test(content) || FAILED_CONTENT.test(body);
}

/** A task that finished did so with its command's exit code: one that is not zero is a failure. */
function exitOutcomeOf(outcome: TaskEnd, content: string, body: string): TaskEnd {
  if (outcome !== "completed") {
    return outcome;
  }
  const exitCode = EXIT_CODE.exec(body)?.groups?.exitCode;
  if ((exitCode !== undefined && Number(exitCode) !== 0) || isMarkedFailed(content, body)) {
    return "failed";
  }
  return "completed";
}

/** What a message that is no task's banner says of its sender: only a conversation's report is an end. */
function noteStatusOf(
  sender: string | undefined,
  content: string,
  body: string,
): WakeupMessageStep["status"] {
  if (sender === undefined || TASK_NAME.test(sender)) {
    return "running";
  }
  if (isMarkedFailed(content, body)) {
    return "failed";
  }
  return "completed";
}

function parseSystemMessage(record: JsonRecord): WakeupTranscriptStep | undefined {
  const content = stringField(record, "content") ?? "";
  if (!content.includes("[Message]")) {
    return undefined;
  }
  const sender = SENDER.exec(content)?.groups?.sender;
  const contentIdx = content.indexOf("content=");
  let said = content.replace(CLOSING, "");
  if (contentIdx !== -1) {
    said = said.slice(contentIdx + "content=".length);
  }
  const body = said.trim();
  const idle = IDLE_SUBAGENT.exec(body);
  if (sender === forms.idleSubagent.sender && idle !== null) {
    const summary = clipText(body.slice(idle[0].length));
    return {
      kind: "wakeup_message",
      sender: idle.groups?.subagent,
      taskId: undefined,
      status: "completed",
      summary,
    };
  }
  const named = namedExitOf(body);
  if (named === undefined || (sender !== undefined && sender !== named.taskId)) {
    const status = noteStatusOf(sender, content, body);
    return { kind: "wakeup_message", sender, taskId: undefined, status, summary: clipText(said) };
  }
  const status = exitOutcomeOf(named.outcome, content, body);
  let summary = resultTextOf(said);
  const waited = WAIT_RESULT.exec(body)?.groups;
  if (status === "completed" && waited !== undefined) {
    summary = `${waited.seat} reached ${waited.state}`;
  }
  return { kind: "wakeup_message", sender, taskId: named.taskId, status, summary: clipText(summary) };
}

/** Whether `agy` describes a task, as it begins, as a one-shot timer: a recurring schedule is described otherwise. */
function isOneShotTimer(description: string | undefined): boolean {
  return description !== undefined && ONE_SHOT_TIMER.test(description);
}

/**
 * What a step reports, of which name. A task is named by its banner alone, and a banner whose sender is another is
 * no one's end. A sender that is a task has not ended without one, whatever the step's status says.
 */
function wakeupReportOf(step: WakeupMessageStep): WakeupReport {
  const { sender, taskId, status } = step;
  if (taskId !== undefined) {
    if (sender !== undefined && sender !== taskId) {
      return { kind: "unrecognized" };
    }
    if (status === "running") {
      return { kind: "progress", name: taskId };
    }
    return { kind: "exit", name: taskId, outcome: status };
  }
  if (sender === undefined) {
    return { kind: "unrecognized" };
  }
  if (status === "running") {
    return { kind: "progress", name: sender };
  }
  if (TASK_NAME.test(sender)) {
    return { kind: "unrecognized" };
  }
  return { kind: "report", name: sender, outcome: status };
}

export type { WakeupMessageStep, WakeupReport };
export { isOneShotTimer, parseSystemMessage, wakeupReportOf };
