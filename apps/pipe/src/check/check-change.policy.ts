import { numberField, recordField, stringField } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import {
  changeMade,
  changeRefusals,
  heldMessage,
  requestsOf,
  shownWaiting,
} from "./check-change-held.policy.ts";
import {
  echoesOf,
  errorResults,
  firstSeen,
  isRuleRecord,
  readSeen,
  requestSent,
  resultsNaming,
  resultWords,
} from "./check-events.policy.ts";
import {
  answerMeasure,
  counted,
  type Judging,
  onceMeasure,
  sentOf,
  unanswered,
} from "./check-measure.policy.ts";
import { isRunBy, type Pick } from "./check-model.policy.ts";
import { oneResult } from "./check-one-result.policy.ts";
import type { Measure, SentChange } from "./check-result.types.ts";
import { backgroundTasks, isSystem, shownText } from "./check-rows.policy.ts";
import { stepsOf } from "./check-steps.policy.ts";
import type { Observation, SentMessage } from "./check-timeline.types.ts";

/*
 * The person picks another model, or another effort with it, while the agent has work running. An agent such as `agy`
 * takes either only as it starts, and one conversation has one of it, so the change is made once that work has ended,
 * and the message sent after it is held until then (`check-change-held.policy.ts` says what that is held to). What is
 * judged beside it is what Desktop is told and what the agent and its processes did:
 * - the reply to the message sent next is run by the model picked, by the agent's own transcript, and shown to Desktop
 *   under that model: Desktop being told of the new model proves nothing of which one ran;
 * - each message is read once and shown as taken in once, the work is neither run again nor lost, and each message has
 *   a turn and one result of its own, none of them an error.
 * A change that finds the work over is made at once, and asks nothing of it. The command in the middle of a turn is
 * judged here, the work left in the background in `check-change-background.policy.ts`, and a command that never ends
 * in `check-change-endless.policy.ts`.
 */

const REPLY = "the reply after the change";
const ERRORS = "turns that ended in an error";

/** What every one of these questions needs of its run: what was sent, and when. */
interface Changed {
  readonly first: SentMessage;
  readonly later: SentMessage;
  readonly change: SentChange;
  readonly firstSentAt: number;
  /** Desktop's request for the model picked, and when it was sent. */
  readonly asked: Observation;
  readonly changedAt: number;
}

function changedOf({ run, timeline }: Judging): Changed | undefined {
  const { first, later, change } = run;
  const firstSentAt = sentOf(timeline, first);
  const asked = requestSent(timeline, change?.modelRequest);
  if (
    first === undefined ||
    later === undefined ||
    change === undefined ||
    firstSentAt === undefined ||
    asked === undefined
  ) {
    return undefined;
  }
  return { first, later, change, firstSentAt, asked, changedAt: asked.at };
}

function neverChanged({ run, check }: Judging): readonly Measure[] {
  const note = run.stopped ?? "the change was never sent";
  return [unanswered("model change answered", { boundMs: check.bounds.answerMs, note })];
}

/** The answers to a change that found no work running: each with success, within the person's "promptly". */
function changeAnswered(judging: Judging, change: SentChange): readonly Measure[] {
  return requestsOf(change).map(({ name, request }) =>
    answerMeasure(judging, { name, request, unsent: "the change was never sent" }),
  );
}

/**
 * The answers to a change sent while a turn ran that ended at `endedAt`: once it ended, or at once where it was over
 * by then.
 */
function changeTaken(
  judging: Judging,
  input: { readonly changed: Changed; readonly endedAt: number | undefined },
): readonly Measure[] {
  const { change, changedAt } = input.changed;
  if (input.endedAt !== undefined && input.endedAt < changedAt) {
    return changeAnswered(judging, change);
  }
  return changeMade(judging, { change, endedAt: input.endedAt });
}

/** The change did not meet the work the question is about, and why: its answer is still judged, as `answered`. */
function asksNothing(input: {
  readonly answered: readonly Measure[];
  readonly note: string;
}): readonly Measure[] {
  return [...input.answered, counted("the work at the change", { verdict: "unanswered", note: input.note })];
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

/**
 * The reply to `later`: which model ran it, and under which Desktop was shown it, against the model `by` names, which
 * the person `chose` so. With no model named, as for a launch that names none, nothing can be said of it.
 */
function replyBy(
  judging: Judging,
  input: { readonly later: SentMessage; readonly by: Pick | undefined; readonly chose: string },
): Measure {
  const { timeline } = judging;
  const { later, by } = input;
  if (by === undefined) {
    const note = `the model the person ${input.chose} is not known`;
    return counted(REPLY, { verdict: "unanswered", note });
  }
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
  const named = [by.model, by.effort].filter((part) => part !== undefined).join(" at ");
  if (!isRunBy(ran, { timeline, pick: by })) {
    return counted(REPLY, { verdict: "failed", note: `run by ${ran}, where ${named} was ${input.chose}` });
  }
  const under = stringField(recordField(shown.record, "message"), "model") ?? "no model";
  if (under !== by.model) {
    const note = `shown to Desktop under ${under}, where ${named} was ${input.chose}`;
    return counted(REPLY, { verdict: "failed", note });
  }
  return counted(REPLY, { verdict: "passed", note: `run by ${ran}` });
}

/** The reply to the message sent after the change: run by the model picked, and shown to Desktop under it. */
function replyMeasure(judging: Judging, { later, change }: Changed): Measure {
  return replyBy(judging, { later, by: change, chose: "picked" });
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
  const endedAt = resultsNaming(timeline, [first])[0]?.at;
  const answered = changeTaken(judging, { changed, endedAt });
  if (command !== undefined && command.startAt > changedAt) {
    return asksNothing({ answered, note: "the agent's command had not started before the change" });
  }
  if (command?.endAt !== undefined && command.endAt < changedAt) {
    return asksNothing({ answered, note: "the agent's command had ended before the change" });
  }
  if (backgroundTasks(timeline, { after: firstSentAt, until: run.endAt }).length > 0) {
    const refused = changeRefusals(judging, change);
    return asksNothing({ answered: refused, note: "the agent ran its command in the background" });
  }
  const finished = timeline.filter(
    ({ source, record }) =>
      source === "desktopOut" &&
      isSystem(record, "task_notification") &&
      record.status === "completed" &&
      stringField(record, "summary")?.includes(first.marker) === true,
  );
  return [
    shownWaiting(judging, change),
    ...answered,
    onceMeasure("the turn's command started", commands.length),
    onceMeasure("the turn's command finished, as Desktop is told", finished.length),
    ...heldMessage(judging, { later, change }),
    ...takenOnce(judging, [first, later]),
    replyMeasure(judging, changed),
    oneResult(judging, { name: "one result for the first message", noun: "message", messages: [first] }),
    oneResult(judging, { name: "one result for the later message", noun: "message", messages: [later] }),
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
  replyBy,
  replyMeasure,
  takenOnce,
};
