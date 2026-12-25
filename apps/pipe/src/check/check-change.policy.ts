import { numberField, recordField, stringField } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { firstSeen, isRuleRecord, readSeen, requestSentAt, resultAt } from "./check-events.policy.ts";
import { laterMessage, midTurnLater } from "./check-later.policy.ts";
import {
  answerMeasure,
  counted,
  type Judging,
  measured,
  onceMeasure,
  sentOf,
  unanswered,
} from "./check-measure.policy.ts";
import { isRunBy } from "./check-model.policy.ts";
import { oneResult } from "./check-one-result.policy.ts";
import type { Measure, SentChange } from "./check-result.types.ts";
import {
  type BackgroundTask,
  backgroundTasks,
  broughtUpAt,
  endsOf,
  goneAt,
  isSystem,
  runningAt,
  shownText,
} from "./check-rows.policy.ts";
import { stepsOf } from "./check-steps.policy.ts";
import type { SentMessage } from "./check-timeline.types.ts";

/*
 * The person picks another model, or another effort with it, while the agent has work running. An agent such as `agy`
 * takes either only as it starts, so the change can be refused, taken and not made, or made at the cost of the work.
 * What is judged is what Desktop is told and what the agent and its processes did:
 * - each request is answered with success within the person's "promptly"; a refusal fails, with its words;
 * - the reply to the message sent next is run by the model picked, by the agent's own transcript, and shown to Desktop
 *   under that model: Desktop being told of the new model proves nothing of which one ran;
 * - the work is neither run again nor lost: it starts once, Desktop is told once that it ended as it should, and the
 *   agent speaks of the end of what ran in the background.
 * Work that ended before the change asks nothing.
 */

const REPLY = "the reply after the change";
const STARTED = "the background work started, as Desktop is shown";
const ENDED = "its end, as Desktop is told";
const BROUGHT_UP = "its end brought up by the agent";
const STOPPED_COMMAND = "the stopped command's processes ended";

/** What every one of these questions needs of its run: what was sent, and when. */
interface Changed {
  readonly first: SentMessage;
  readonly later: SentMessage;
  readonly change: SentChange;
  readonly firstSentAt: number;
  readonly changedAt: number;
}

function changedOf({ run, timeline }: Judging): Changed | undefined {
  const { first, later, change } = run;
  const firstSentAt = sentOf(timeline, first);
  const changedAt = requestSentAt(timeline, change?.modelRequest);
  if (
    first === undefined ||
    later === undefined ||
    change === undefined ||
    firstSentAt === undefined ||
    changedAt === undefined
  ) {
    return undefined;
  }
  return { first, later, change, firstSentAt, changedAt };
}

/** The question asked nothing, and why. */
function asksNothing(judging: Judging, note: string): readonly Measure[] {
  return [unanswered("model change answered", { boundMs: judging.check.bounds.answerMs, note })];
}

function neverChanged(judging: Judging): readonly Measure[] {
  return asksNothing(judging, judging.run.stopped ?? "the change was never sent");
}

/** The answer to the model change, and to the effort change where one was sent. */
function changeAnswered(judging: Judging, change: SentChange): readonly Measure[] {
  const unsent = "the change was never sent";
  const model = answerMeasure(judging, {
    name: "model change answered",
    request: change.modelRequest,
    unsent,
  });
  if (change.effortRequest === undefined) {
    return [model];
  }
  return [
    model,
    answerMeasure(judging, { name: "effort change answered", request: change.effortRequest, unsent }),
  ];
}

/** What the agent's transcript names as the model of its first model step after it read the message. */
function modelAfterRead(judging: Judging, message: SentMessage): string | undefined {
  const { timeline, check } = judging;
  const read = numberField(readSeen(timeline, { message, rule: check.read })?.record, "step_index");
  if (read === undefined) {
    return undefined;
  }
  return timeline
    .filter(({ source, record }) => source === "transcript" && isRuleRecord(record, check.step))
    .filter(({ record }) => (numberField(record, "step_index") ?? read) > read)
    .map(({ record }) => stringField(record, check.stepModelField))
    .find((model) => model !== undefined);
}

/** The reply to the message sent after the change: which model ran it, and under which Desktop was shown it. */
function replyMeasure(judging: Judging, { later, change }: Changed): Measure {
  const { timeline } = judging;
  const ran = modelAfterRead(judging, later);
  const shown = firstSeen(timeline, {
    source: "desktopOut",
    after: sentOf(timeline, later),
    where: (record: JsonRecord): boolean =>
      record.type === "assistant" && shownText(record).includes(later.reply),
  });
  if (ran === undefined || shown === undefined) {
    const note = judging.run.stopped ?? `the agent never replied ${later.reply}`;
    return unanswered(REPLY, { boundMs: judging.check.bounds.readMs, note });
  }
  const picked = [change.model, change.effort].filter((part) => part !== undefined).join(" at ");
  if (!isRunBy(ran, { timeline, pick: change })) {
    return counted(REPLY, { verdict: "failed", note: `run by ${ran}, where ${picked} was picked` });
  }
  const under = stringField(recordField(shown.record, "message"), "model") ?? "no model";
  if (under !== change.model) {
    return counted(REPLY, {
      verdict: "failed",
      note: `shown to Desktop under ${under}, where ${picked} was picked`,
    });
  }
  return counted(REPLY, { verdict: "passed", note: `run by ${ran}` });
}

/** The change while the turn's own command runs, and the message sent into that turn. */
function midTurnChange(judging: Judging): readonly Measure[] {
  const { timeline, run } = judging;
  const changed = changedOf(judging);
  if (changed === undefined) {
    return neverChanged(judging);
  }
  const { first, later, change, firstSentAt, changedAt } = changed;
  const commands = stepsOf(timeline).filter((step) => step.title.includes(first.marker));
  const [command] = commands;
  if (command?.endAt !== undefined && command.endAt < changedAt) {
    return asksNothing(judging, "the agent's command had ended before the change");
  }
  if (backgroundTasks(timeline, { after: firstSentAt, until: run.endAt }).length > 0) {
    return asksNothing(judging, "the agent ran its command in the background");
  }
  const finished = timeline.filter(
    ({ source, record }) =>
      source === "desktopOut" &&
      isSystem(record, "task_notification") &&
      record.status === "completed" &&
      stringField(record, "summary")?.includes(first.marker) === true,
  );
  return [
    ...changeAnswered(judging, change),
    onceMeasure("the turn's command started", commands.length),
    onceMeasure("the turn's command finished, as Desktop is told", finished.length),
    ...midTurnLater(judging, later),
    replyMeasure(judging, changed),
    oneResult(judging, { name: "one result for the turn", noun: "message", messages: [first, later] }),
  ];
}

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
  const ends = endsOf(judging.timeline, input.task);
  const wrong = ends.find(({ status }) => status !== input.as);
  if (wrong !== undefined) {
    return counted(ENDED, { verdict: "failed", note: `${wrong.status}, not ${input.as}` });
  }
  return onceMeasure(ENDED, ends.length);
}

/** The end of the work, and the agent's words on it, which only a turn after the next message's shows for certain. */
function endBroughtUp(
  judging: Judging,
  input: { readonly task: BackgroundTask; readonly later: SentMessage },
): readonly Measure[] {
  const { timeline, check } = judging;
  const { task, later } = input;
  const boundMs = check.bounds.broughtUpMs;
  const told = endTold(judging, { task, as: "completed" });
  const [end] = endsOf(timeline, task);
  if (end === undefined) {
    return [told];
  }
  const answeredBy = resultAt(timeline, sentOf(timeline, later) ?? end.at);
  if (answeredBy === undefined || end.at < answeredBy) {
    const note = "the work ended before the next message was answered";
    return [told, unanswered(BROUGHT_UP, { boundMs, note })];
  }
  return [
    told,
    measured(judging, { name: BROUGHT_UP, start: end.at, end: broughtUpAt(timeline, task), boundMs }),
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
    ...laterMessage(judging, changed.later),
    replyMeasure(judging, changed),
    onceMeasure(STARTED, work.tasks.length),
    ...endBroughtUp(judging, { task: work.task, later: changed.later }),
  ];
}

/** Desktop's stop of the command left in the background, after the change, and the message sent next. */
function stopTaskChange(judging: Judging): readonly Measure[] {
  const { timeline, run, check } = judging;
  const changed = changedOf(judging);
  const stopSentAt = requestSentAt(timeline, run.stopTask);
  if (changed === undefined || stopSentAt === undefined) {
    return neverChanged(judging);
  }
  const work = workOf(judging, changed);
  if (typeof work === "string") {
    return asksNothing(judging, work);
  }
  if ((runningAt(timeline, stopSentAt) ?? 0) === 0) {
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
      start: stopSentAt,
      end: goneAt(timeline, stopSentAt),
      boundMs: check.bounds.stoppedMs,
    }),
    endTold(judging, { task: work.task, as: "stopped" }),
    ...laterMessage(judging, changed.later),
    replyMeasure(judging, changed),
  ];
}

export { backgroundChange, midTurnChange, stopTaskChange };
