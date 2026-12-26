import { numberField, recordField, stringField } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import {
  echoesOf,
  errorResults,
  firstSeen,
  isRuleRecord,
  readSeen,
  requestSent,
  resultWords,
} from "./check-events.policy.ts";
import { midTurnLater } from "./check-later.policy.ts";
import {
  answerMeasure,
  counted,
  type Judging,
  onceMeasure,
  sentOf,
  unanswered,
} from "./check-measure.policy.ts";
import { isRunBy } from "./check-model.policy.ts";
import { oneResult } from "./check-one-result.policy.ts";
import type { Measure, SentChange } from "./check-result.types.ts";
import { backgroundTasks, isSystem, shownText } from "./check-rows.policy.ts";
import { stepsOf } from "./check-steps.policy.ts";
import type { SentMessage } from "./check-timeline.types.ts";

/*
 * The person picks another model, or another effort with it, while the agent has work running. An agent such as `agy`
 * takes either only as it starts, so the change can be refused, taken and not made, or made at the cost of the work.
 * What is judged is what Desktop is told and what the agent and its processes did:
 * - each request is answered with success within the person's "promptly"; a refusal fails, with its words;
 * - the reply to the message sent next is run by the model picked, by the agent's own transcript, and shown to Desktop
 *   under that model: Desktop being told of the new model proves nothing of which one ran;
 * - each message is read once and shown as taken in once, the work is neither run again nor lost, and each turn ends
 *   with one result, none of them an error.
 * Work that had not started at the change, or had ended by then, asks nothing. The command in the middle of a turn is
 * judged here, the work left in the background in `check-change-background.policy.ts`.
 */

const REPLY = "the reply after the change";
const ERRORS = "turns that ended in an error";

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
  const changedAt = requestSent(timeline, change?.modelRequest)?.at;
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

function neverChanged({ run, check }: Judging): readonly Measure[] {
  const note = run.stopped ?? "the change was never sent";
  return [unanswered("model change answered", { boundMs: check.bounds.answerMs, note })];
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

/** The change found no work running, and why: the question asks nothing of the work, but a refusal is one still. */
function asksNothing(
  judging: Judging,
  { change, note }: { readonly change: SentChange; readonly note: string },
): readonly Measure[] {
  return [
    ...changeAnswered(judging, change),
    counted("the work at the change", { verdict: "unanswered", note }),
  ];
}

/** Each message is read by the agent once, and shown to Desktop as taken in once, whatever the change restarts. */
function takenOnce({ timeline, check, run }: Judging, messages: readonly SentMessage[]): readonly Measure[] {
  return messages.flatMap((message) => {
    const reads = timeline.filter(
      ({ at, source, record }) =>
        source === "transcript" && at <= run.endAt && isRuleRecord(record, check.read, message.marker),
    );
    return [
      onceMeasure(`the agent's reads of ${message.label}`, reads.length),
      onceMeasure(`${message.label} shown to Desktop as taken in`, echoesOf(timeline, message).length),
    ];
  });
}

/** No turn of the scenario ended in an error, whichever message it was for. */
function noErrors({ timeline, run }: Judging, { firstSentAt }: Changed): Measure {
  const [failed] = errorResults(timeline, { after: firstSentAt, until: run.endAt });
  if (failed === undefined) {
    return counted(ERRORS, { verdict: "passed", note: "none" });
  }
  return counted(ERRORS, { verdict: "failed", note: JSON.stringify(resultWords(failed.record)) });
}

/** What the agent's transcript names as the model of its first model step after it read the message. */
function modelAfterRead(judging: Judging, message: SentMessage): string | undefined {
  const { timeline, check, run } = judging;
  const read = numberField(readSeen(timeline, { message, rule: check.read })?.record, "step_index");
  if (read === undefined) {
    return undefined;
  }
  return timeline
    .filter(
      ({ at, source, record }) =>
        source === "transcript" && at <= run.endAt && isRuleRecord(record, check.step),
    )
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
    until: judging.run.endAt,
    where: (record: JsonRecord): boolean =>
      record.type === "assistant" && shownText(record).includes(later.reply),
  });
  const { bounds, agent, stepModelField } = judging.check;
  if (shown === undefined) {
    const note = judging.run.stopped ?? `the agent never replied ${later.reply}`;
    return unanswered(REPLY, { boundMs: bounds.readMs, note });
  }
  if (ran === undefined) {
    const note = `${agent}'s transcript names no model for it (field \`${stepModelField}\`)`;
    return unanswered(REPLY, { boundMs: bounds.readMs, note });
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
  if (command !== undefined && command.startAt > changedAt) {
    return asksNothing(judging, { change, note: "the agent's command had not started before the change" });
  }
  if (command?.endAt !== undefined && command.endAt < changedAt) {
    return asksNothing(judging, { change, note: "the agent's command had ended before the change" });
  }
  if (backgroundTasks(timeline, { after: firstSentAt, until: run.endAt }).length > 0) {
    return asksNothing(judging, { change, note: "the agent ran its command in the background" });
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
    ...takenOnce(judging, [first, later]),
    replyMeasure(judging, changed),
    oneResult(judging, { name: "one result for the turn", noun: "message", messages: [first, later] }),
    noErrors(judging, changed),
  ];
}

export type { Changed };
export {
  asksNothing,
  changeAnswered,
  changedOf,
  midTurnChange,
  neverChanged,
  noErrors,
  replyMeasure,
  takenOnce,
};
