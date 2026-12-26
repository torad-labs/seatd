import { stringField } from "../acp/acp-json.policy.ts";
import {
  asksNothing,
  type Changed,
  changeAnswered,
  changedOf,
  neverChanged,
  replyMeasure,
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
  workEnd,
} from "./check-rows.policy.ts";
import { stepsOf } from "./check-steps.policy.ts";
import type { SentMessage } from "./check-timeline.types.ts";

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
  input: { readonly task: BackgroundTask; readonly later: SentMessage },
): readonly Measure[] {
  const boundMs = judging.check.bounds.broughtUpMs;
  const told = endTold(judging, { task: input.task, as: "completed" });
  const end = workEnd(judging.timeline, input);
  if (end === undefined) {
    return [told];
  }
  if (end.isEarly) {
    const note = "the work ended before the next message was answered";
    return [told, unanswered(BROUGHT_UP, { boundMs, note })];
  }
  return [told, measured(judging, { name: BROUGHT_UP, start: end.at, end: end.spokenAt, boundMs })];
}

/** The work is started once, as Desktop is shown it, and the agent does not run its command again after the change. */
function startedOnce(
  { timeline, run }: Judging,
  input: { readonly changed: Changed; readonly tasks: readonly BackgroundTask[]; readonly command: string },
): readonly Measure[] {
  const again = stepsOf(timeline).filter(
    ({ startAt, title }) =>
      startAt >= input.changed.changedAt && startAt <= run.endAt && title.includes(input.command),
  );
  let rerun = counted(RERUN, { verdict: "passed", note: "never" });
  if (again.length > 0) {
    rerun = counted(RERUN, { verdict: "failed", note: `${again.length} more started` });
  }
  return [onceMeasure(STARTED, input.tasks.length), rerun];
}

/** The message sent after the change: given, read, answered by the model picked, and its turn ended once. */
function nextAnswered(judging: Judging, changed: Changed): readonly Measure[] {
  return [
    ...laterMessage(judging, changed.later),
    replyMeasure(judging, changed),
    oneResult(judging, {
      name: "one result for the next message",
      noun: "message",
      messages: [changed.later],
    }),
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
    return asksNothing(judging, work);
  }
  return [
    ...changeAnswered(judging, changed.change),
    ...nextAnswered(judging, changed),
    ...startedOnce(judging, { changed, tasks: work.tasks, command: changed.first.marker }),
    ...endBroughtUp(judging, { task: work.task, later: changed.later }),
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
    return asksNothing(judging, work);
  }
  if ((lastRunning(timeline.slice(0, timeline.indexOf(stop))) ?? 0) === 0) {
    return [
      ...changeAnswered(judging, changed.change),
      counted(STOPPED_COMMAND, {
        verdict: "failed",
        note: "none ran the command any more as its stop was sent, though it had not ended",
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
