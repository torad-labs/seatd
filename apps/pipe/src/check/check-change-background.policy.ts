import { stringField } from "../acp/acp-json.policy.ts";
import {
  asksNothing,
  type Changed,
  changeAnswered,
  changedOf,
  neverChanged,
  noErrors,
  replyMeasure,
  takenOnce,
} from "./check-change.policy.ts";
import { messageSent, requestSent, seenAfter } from "./check-events.policy.ts";
import { laterMessage } from "./check-later.policy.ts";
import {
  answerMeasure,
  counted,
  type Judging,
  measured,
  onceMeasure,
  unanswered,
} from "./check-measure.policy.ts";
import { oneResult } from "./check-one-result.policy.ts";
import type { Measure } from "./check-result.types.ts";
import {
  type BackgroundTask,
  backgroundTasks,
  endsOf,
  goneAt,
  lastRunning,
  subagentCommands,
  workEnd,
} from "./check-rows.policy.ts";
import { stepsOf } from "./check-steps.policy.ts";
import type { Observation } from "./check-timeline.types.ts";
import { seconds } from "./check-waiting.policy.ts";

/*
 * The change of model once the turn ended with a command or a subagent left in the background (`check-change.policy.ts`
 * says what every change is held to). The work starts once, and its command is not run again, in the background or in a
 * turn. Desktop is told once that it ended as it should, and the agent speaks of that end; or, where Desktop stops the
 * command, its processes end and none runs it again once the next message started the agent on the new model.
 */

const STARTED = "the background work started, as Desktop is shown";
const ENDED = "its end, as Desktop is told";
const BROUGHT_UP = "its end brought up by the agent";
const STOPPED_COMMAND = "the stopped command's processes ended";
const RERUN = "its command run again after the change";
const DELEGATED = "the subagent's command run, as Desktop is shown";
const STILL_GONE = "the stopped command after the next message";

/** The work a scenario left in the background; why there is none to ask about, when it is so. */
function workOf(
  { timeline, run }: Judging,
  { firstSentAt, changedAt }: Changed,
): { readonly tasks: readonly BackgroundTask[]; readonly task: BackgroundTask } | string {
  const tasks = backgroundTasks(timeline, { after: firstSentAt, until: run.endAt });
  const [task] = tasks;
  if (task === undefined) {
    return "Desktop was shown nothing running in the background";
  }
  if (endsOf(timeline, task).some(({ at }) => at < changedAt)) {
    return "the background work had ended before the change";
  }
  return { tasks, task };
}

/** Since when the work runs: the step that started its command, or, for a subagent's, the subagent's own start. */
function workStartedAt(
  timeline: readonly Observation[],
  work: { readonly task: BackgroundTask; readonly firstSentAt: number; readonly command: string },
): number {
  const step = stepsOf(timeline).find(
    ({ startAt, title }) =>
      startAt >= work.firstSentAt && startAt <= work.task.startedAt && title.includes(work.command),
  );
  return step?.startAt ?? work.task.startedAt;
}

/** Whether a command that started at `start` had its whole time by `at`, as close as the check sees the two. */
function hasRunOut(
  { check }: Judging,
  { start, at }: { readonly start: number; readonly at: number },
): boolean {
  return at - start >= check.backgroundMs - check.times.sameMomentMs;
}

/** Desktop is told once that the work ended, and that it ended as it should. */
function endTold(judging: Judging, input: { readonly task: BackgroundTask; readonly as: string }): Measure {
  const statuses = endsOf(judging.timeline, input.task).map(({ record }) => stringField(record, "status"));
  const wrong = statuses.find((status) => status !== input.as);
  if (wrong !== undefined) {
    return counted(ENDED, { verdict: "failed", note: `${wrong}, not ${input.as}` });
  }
  return onceMeasure(ENDED, statuses.length);
}

/** The end of the work, and the agent's words on it, which only a turn after the next message's shows for certain. */
function endBroughtUp(
  judging: Judging,
  input: { readonly task: BackgroundTask; readonly changed: Changed },
): readonly Measure[] {
  const { timeline, check, run } = judging;
  const { first, later, firstSentAt } = input.changed;
  const { broughtUpMs: boundMs } = check.bounds;
  const told = endTold(judging, { task: input.task, as: "completed" });
  const end = workEnd(timeline, { task: input.task, later, until: run.endAt });
  if (end === undefined || told.verdict === "failed") {
    return [told];
  }
  const start = workStartedAt(timeline, { task: input.task, firstSentAt, command: first.marker });
  if (!hasRunOut(judging, { start, at: end.at })) {
    const note = `completed after ${seconds(end.at - start)}, where its command takes ${seconds(check.backgroundMs)}`;
    return [counted(ENDED, { verdict: "failed", note })];
  }
  if (end.isEarly) {
    const note = "the work ended before the next message was answered";
    return [told, unanswered(BROUGHT_UP, { boundMs, note })];
  }
  return [told, measured(judging, { name: BROUGHT_UP, start: end.at, end: end.spokenAt, boundMs })];
}

/**
 * The work is started once, as Desktop is shown it, and its command is not run again after the change, by the agent or
 * by a subagent of its. A subagent's work is that command, so it runs it once, before the change or after.
 */
function startedOnce(
  { timeline, run }: Judging,
  input: { readonly changed: Changed; readonly tasks: readonly BackgroundTask[]; readonly command: string },
): readonly Measure[] {
  const { firstSentAt, changedAt } = input.changed;
  const again = stepsOf(timeline).filter(
    ({ startAt, title }) => startAt >= changedAt && startAt <= run.endAt && title.includes(input.command),
  ).length;
  const delegated = subagentCommands(timeline, {
    after: firstSentAt,
    until: run.endAt,
    text: input.command,
  }).size;
  const started = onceMeasure(STARTED, input.tasks.length);
  if (run.name !== "changeSubagent") {
    return [started, neverAgain(again + delegated)];
  }
  if (delegated === 0) {
    const note = "Desktop was never shown the subagent running it";
    return [started, neverAgain(again), counted(DELEGATED, { verdict: "unanswered", note })];
  }
  return [started, neverAgain(again), onceMeasure(DELEGATED, delegated)];
}

function neverAgain(count: number): Measure {
  if (count > 0) {
    return counted(RERUN, { verdict: "failed", note: `${count} more started` });
  }
  return counted(RERUN, { verdict: "passed", note: "never" });
}

/** The message sent after the change is given, and read, by the model picked; each message has one turn and one result. */
function nextAnswered(judging: Judging, changed: Changed): readonly Measure[] {
  const { first, later } = changed;
  return [
    ...laterMessage(judging, later),
    ...takenOnce(judging, [first, later]),
    replyMeasure(judging, changed),
    oneResult(judging, { name: "one result for the first message", noun: "message", messages: [first] }),
    oneResult(judging, { name: "one result for the next message", noun: "message", messages: [later] }),
    noErrors(judging, changed),
  ];
}

/** The change with a command or a subagent left in the background, and the message sent next. */
function backgroundChange(judging: Judging): readonly Measure[] {
  const changed = changedOf(judging);
  if (changed === undefined) {
    return neverChanged(judging);
  }
  const work = workOf(judging, changed);
  if (typeof work === "string") {
    return asksNothing(judging, { change: changed.change, note: work });
  }
  return [
    ...changeAnswered(judging, changed.change),
    ...nextAnswered(judging, changed),
    ...startedOnce(judging, { changed, tasks: work.tasks, command: changed.first.marker }),
    ...endBroughtUp(judging, { task: work.task, changed }),
  ];
}

/** The stopped command is still gone once the message after the change was answered: that is what starts the agent. */
function stillGone({ timeline }: Judging, { later }: Changed): Measure {
  const sent = messageSent(timeline, later);
  let running: number | undefined;
  if (sent !== undefined) {
    running = lastRunning(seenAfter(timeline, sent));
  }
  if (running === undefined) {
    return counted(STILL_GONE, { verdict: "unanswered", note: "the processes were not looked at again" });
  }
  if (running > 0) {
    return counted(STILL_GONE, { verdict: "failed", note: `${running} running it again` });
  }
  return counted(STILL_GONE, { verdict: "passed", note: "none runs it" });
}

/** Desktop's stop of the command left in the background, after the change, and the message sent next. */
function stopTaskChange(judging: Judging): readonly Measure[] {
  const { timeline, run, check } = judging;
  const changed = changedOf(judging);
  const stop = requestSent(timeline, run.stopTask);
  if (changed === undefined || stop === undefined) {
    return neverChanged(judging);
  }
  const work = workOf(judging, changed);
  if (typeof work === "string") {
    return asksNothing(judging, { change: changed.change, note: work });
  }
  const start = workStartedAt(timeline, {
    task: work.task,
    firstSentAt: changed.firstSentAt,
    command: check.backgroundCommand,
  });
  if (hasRunOut(judging, { start, at: stop.at })) {
    const note = "the command had run its whole time before its stop";
    return asksNothing(judging, { change: changed.change, note });
  }
  if ((lastRunning(timeline.slice(0, timeline.indexOf(stop))) ?? 0) === 0) {
    return [
      ...changeAnswered(judging, changed.change),
      counted(STOPPED_COMMAND, {
        verdict: "failed",
        note: "none ran the command any more as its stop was sent, though its time was not up",
      }),
    ];
  }
  return [
    ...changeAnswered(judging, changed.change),
    answerMeasure(judging, {
      name: "the task's stop answered",
      request: run.stopTask,
      unsent: "the stop was never sent",
    }),
    measured(judging, {
      name: STOPPED_COMMAND,
      start: stop.at,
      end: goneAt(seenAfter(timeline, stop)),
      boundMs: check.bounds.stoppedMs,
    }),
    endTold(judging, { task: work.task, as: "stopped" }),
    ...nextAnswered(judging, changed),
    ...startedOnce(judging, { changed, tasks: work.tasks, command: check.backgroundCommand }),
    stillGone(judging, changed),
  ];
}

export { backgroundChange, stopTaskChange };
