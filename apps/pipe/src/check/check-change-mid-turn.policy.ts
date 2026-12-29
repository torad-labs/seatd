import { stringField } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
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
import { changeMade, changeRefusals, heldMessage, shownWaiting } from "./check-change-held.policy.ts";
import { firstSeen, resultsNaming } from "./check-events.policy.ts";
import { type Judging, onceMeasure, sentOf } from "./check-measure.policy.ts";
import { oneResult } from "./check-one-result.policy.ts";
import type { Measure } from "./check-result.types.ts";
import { backgroundTasks, isSystem, shownText } from "./check-rows.policy.ts";
import { stepsOf } from "./check-steps.policy.ts";
import type { Observation } from "./check-timeline.types.ts";

/*
 * The change of model while the turn's own command runs, and the message sent into that turn
 * (`check-change.policy.ts` and `check-change-held.policy.ts` say what every change is held to). The work the change
 * waits behind is that command: an answer before the command ended fails. The agent then still writes its reply to the
 * first message, and is at rest once Desktop was shown it, so the answer is prompt when it comes within its bound of
 * that; one that came before the reply was shown, as the translator answers the moment the agent's turn ended, is as
 * prompt as can be. A command whose end the transcript does not show is taken to end at the first message's result.
 *
 * The message sent into the turn is held until then and answered by the model picked. It may have a turn and a result
 * of its own, or join the first message's turn, in which the agent started on the model picked goes on: then no
 * result names it, its reply was shown before the result that names the first, and the two have that one result.
 */

const TURN_RESULT = "one result for the turn";

/** When Desktop was first shown words of the agent's own that hold `word`, from `after` on. */
function saidAt(
  timeline: readonly Observation[],
  input: { readonly word: string; readonly after: number | undefined },
): number | undefined {
  return firstSeen(timeline, {
    source: "desktopOut",
    after: input.after,
    where: (record: JsonRecord): boolean =>
      record.type === "assistant" && shownText(record).includes(input.word),
  })?.at;
}

/**
 * The answers to a change sent while the turn's command ran, which ended at `endedAt`: no sooner than that end, and
 * promptly once the first message's reply was shown; or at once, where the command was over as the change was sent.
 */
function changeTaken(
  judging: Judging,
  input: { readonly changed: Changed; readonly endedAt: number | undefined },
): readonly Measure[] {
  const { change, changedAt, first } = input.changed;
  const { endedAt } = input;
  if (endedAt === undefined) {
    return changeMade(judging, { change, endedAt });
  }
  if (endedAt < changedAt) {
    return changeAnswered(judging, change);
  }
  const restedAt = saidAt(judging.timeline, { word: first.reply, after: endedAt }) ?? endedAt;
  return changeMade(judging, { change, endedAt, restedAt });
}

/** One result for each message, or, where the later one joined the first message's turn, one for the two. */
function turnResults(judging: Judging, { first, later }: Changed): readonly Measure[] {
  const { timeline } = judging;
  const [ended] = resultsNaming(timeline, [first]);
  const replied = saidAt(timeline, { word: later.reply, after: sentOf(timeline, later) });
  const hasOwn = resultsNaming(timeline, [later]).length > 0;
  if (!hasOwn && ended !== undefined && replied !== undefined && replied <= ended.at) {
    return [oneResult(judging, { name: TURN_RESULT, noun: "message", messages: [first, later] })];
  }
  return [
    oneResult(judging, { name: "one result for the first message", noun: "message", messages: [first] }),
    oneResult(judging, { name: "one result for the later message", noun: "message", messages: [later] }),
  ];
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
  const endedAt = command?.endAt ?? resultsNaming(timeline, [first])[0]?.at;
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
    ...turnResults(judging, changed),
    noErrors(judging, changed),
  ];
}

export { midTurnChange };
