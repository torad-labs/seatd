import { recordField, stringField } from "../acp/acp-json.policy.ts";
import {
  type CardAnswer,
  type CardChoice,
  choiceOf,
  heldChoice,
  isForHeld,
  shownCards,
} from "./check-card.policy.ts";
import {
  asksNothing,
  type Changed,
  changeAnswered,
  changedOf,
  neverChanged,
  replyBy,
  replyMeasure,
} from "./check-change.policy.ts";
import { endTold, nextAnswered, startedOnce, type Work, workOf } from "./check-change-background.policy.ts";
import { changeMade, shownWaiting } from "./check-change-held.policy.ts";
import { answerSeen, messageSent, requestSent, resultsNaming, seenAfter } from "./check-events.policy.ts";
import { counted, type Judging, measured, unanswered } from "./check-measure.policy.ts";
import { pickInForce } from "./check-model.policy.ts";
import type { Measure } from "./check-result.types.ts";
import { endsOf, goneAt, lastRunning } from "./check-rows.policy.ts";
import type { Observation } from "./check-timeline.types.ts";

/*
 * The change of model with a command in the background that never ends: the change can then be made only by what the
 * person chooses on the card written for the message they sent after it (`check-card.policy.ts`). Each choice is a
 * question of its own, and each first holds the two cards to their bound: the one for the change, and the one written
 * anew for the held message.
 * - `Switch now`: the command's processes end, Desktop is told once that it stopped, the change is answered with
 *   success then, and the held message is answered by the model picked, in a turn of its own.
 * - `Send with` the model in force: the change is answered as cancelled, which is what the person asked for, the held
 *   message is answered by the model in force, and the command runs on, with no end of it told.
 * - `Wait` is judged in `check-change-wait.policy.ts`.
 * A command that never ends is ended by the check itself once it is done watching, with Desktop's stop of its task:
 * nothing from that stop on is the scenario's.
 */

const HELD_CARD = "the card written for the held message";
const CHOICE = "the person's choice on it";
const ENDED = "the command's processes ended";
const DROPPED = "the change dropped";
const STILL_RUNS = "the command after the message was answered";
const NO_END = "an end of the command, as Desktop is told";
/** What the refusal of a change the person dropped holds. */
const CANCELLED = "cancelled";

/** What a scenario is judged from once the person answered the card written for the held message. */
interface Chosen {
  readonly changed: Changed;
  readonly work: Work;
  readonly answer: CardAnswer;
}

/** The card written for the held message, sent within the person's "promptly" of the message. */
function heldCard(judging: Judging, { later }: Changed): Measure {
  const { timeline, check, run } = judging;
  const boundMs = check.bounds.answerMs;
  const sent = messageSent(timeline, later);
  if (sent === undefined) {
    return unanswered(HELD_CARD, { boundMs, note: run.stopped ?? "the next message was never sent" });
  }
  const card = shownCards(seenAfter(timeline, sent)).find(isForHeld);
  return measured(judging, { name: HELD_CARD, start: sent.at, end: card?.shown.at, boundMs });
}

/**
 * A change that met a command which never ends: the two cards, then what `after` holds the person's `choice` to. A
 * run in which that choice was never made asks nothing more.
 */
function endlessChange(
  judging: Judging,
  input: { readonly choice: CardChoice; after(chosen: Chosen): readonly Measure[] },
): readonly Measure[] {
  const changed = changedOf(judging);
  if (changed === undefined) {
    return neverChanged(judging);
  }
  const { change, later } = changed;
  const work = workOf(judging, changed);
  if (typeof work === "string") {
    return asksNothing({ answered: changeAnswered(judging, change), note: work });
  }
  const shown = [shownWaiting(judging, change), heldCard(judging, changed)];
  const answer = heldChoice(judging.timeline, later);
  if (answer === undefined || choiceOf(answer.label) !== input.choice) {
    const note = "no card written for the held message was given the scenario's choice";
    return [...shown, counted(CHOICE, { verdict: "unanswered", note })];
  }
  return [...shown, ...input.after({ changed, work, answer })];
}

/** What was seen before the check's own stop of the command: the scenario's, as nothing from that stop on is. */
function watched({ timeline, run }: Judging): readonly Observation[] {
  const stop = requestSent(timeline, run.stopTask);
  if (stop === undefined) {
    return timeline;
  }
  return timeline.slice(0, timeline.indexOf(stop));
}

/** The command's processes, running as the person chose `Switch now`, are gone within their bound of that choice. */
function processesEnded(judging: Judging, { sent }: CardAnswer): Measure {
  const { timeline, check } = judging;
  if ((lastRunning(timeline.slice(0, timeline.indexOf(sent))) ?? 0) === 0) {
    const note = "none ran the command any more as the person chose Switch now";
    return counted(ENDED, { verdict: "failed", note });
  }
  const end = goneAt(seenAfter(timeline, sent));
  return measured(judging, { name: ENDED, start: sent.at, end, boundMs: check.bounds.stoppedMs });
}

/** `Switch now`: the command ends, the change is made then, and the model picked answers the held message. */
function switchedNow(judging: Judging): readonly Measure[] {
  return endlessChange(judging, {
    choice: "switchNow",
    after: ({ changed, work, answer }: Chosen): readonly Measure[] => {
      const seen: Judging = { ...judging, timeline: watched(judging) };
      const [ended] = endsOf(seen.timeline, work.task);
      const command = judging.check.endlessCommand;
      return [
        processesEnded(judging, answer),
        endTold(seen, { task: work.task, as: "stopped" }),
        ...changeMade(judging, { change: changed.change, endedAt: ended?.at }),
        ...nextAnswered(judging, { changed, reply: replyMeasure(judging, changed) }),
        ...startedOnce(judging, { changed, tasks: work.tasks, command }),
      ];
    },
  });
}

/** The change the person dropped is answered as cancelled, within the person's "promptly" of their choice. */
function dropped(judging: Judging, { changed, answer }: Chosen): Measure {
  const { timeline, check } = judging;
  const answered = answerSeen(timeline, changed.change.modelRequest.requestId);
  const start = answer.sent.at;
  let end: number | undefined;
  if (answered !== undefined) {
    end = Math.max(answered.at, start);
  }
  const measure = measured(judging, { name: DROPPED, start, end, boundMs: check.bounds.answerMs });
  const response = recordField(answered?.record, "response");
  if (response === undefined) {
    return measure;
  }
  if (response.subtype !== "error") {
    const note = "answered with success, where the person kept the model in force";
    return { ...measure, verdict: "failed", note };
  }
  const words = stringField(response, "error") ?? "no reason given";
  if (!words.includes(CANCELLED)) {
    return { ...measure, verdict: "failed", note: `refused: ${JSON.stringify(words)}` };
  }
  return measure;
}

/** How many of the run's processes ran the command at the last look, which must be some. */
function stillRuns(running: number | undefined): Measure {
  if (running === undefined) {
    return counted(STILL_RUNS, { verdict: "unanswered", note: "the processes were not looked at then" });
  }
  if (running === 0) {
    return counted(STILL_RUNS, { verdict: "failed", note: "none runs it any more" });
  }
  return counted(STILL_RUNS, { verdict: "passed", note: `${running} running it` });
}

/** The command runs on once the held message was answered, and Desktop was told no end of it. */
function leftRunning(judging: Judging, { changed, work }: Chosen): readonly Measure[] {
  const seen = watched(judging);
  const [answered] = resultsNaming(seen, [changed.later]);
  let running: number | undefined;
  if (answered !== undefined) {
    running = lastRunning(seenAfter(seen, answered));
  }
  const [end] = endsOf(seen, work.task);
  if (end === undefined) {
    return [stillRuns(running), counted(NO_END, { verdict: "passed", note: "none" })];
  }
  const note = `told as ${stringField(end.record, "status") ?? "ended"}`;
  return [stillRuns(running), counted(NO_END, { verdict: "failed", note })];
}

/** `Send with` the model in force: the change is dropped, that model answers the held message, the command runs on. */
function sentWithModelInForce(judging: Judging): readonly Measure[] {
  const { timeline, check } = judging;
  return endlessChange(judging, {
    choice: "sendHeld",
    after: (chosen: Chosen): readonly Measure[] => {
      const { changed, work } = chosen;
      const by = pickInForce(timeline, { check, before: changed.asked });
      const reply = replyBy(judging, { later: changed.later, by, chose: "kept" });
      return [
        dropped(judging, chosen),
        ...nextAnswered(judging, { changed, reply }),
        ...leftRunning(judging, chosen),
        ...startedOnce(judging, { changed, tasks: work.tasks, command: check.endlessCommand }),
      ];
    },
  });
}

export type { Chosen };
export { endlessChange, sentWithModelInForce, switchedNow };
