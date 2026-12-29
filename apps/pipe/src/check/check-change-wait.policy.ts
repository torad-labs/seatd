import { numberField } from "../acp/acp-json.policy.ts";
import {
  answerOn,
  isForHeld,
  isStanding,
  type ShownCard,
  shownCards,
  withdrawalOf,
} from "./check-card.policy.ts";
import { noErrors } from "./check-change.policy.ts";
import { startedOnce } from "./check-change-background.policy.ts";
import { type Chosen, endlessChange } from "./check-change-endless.policy.ts";
import { requestsOf } from "./check-change-held.policy.ts";
import { answerSeen, givenAt, repliedAt, resultsNaming, seenAfter, sentAt } from "./check-events.policy.ts";
import { counted, type Judging, measured, unanswered } from "./check-measure.policy.ts";
import type { Measure, SentChange } from "./check-result.types.ts";
import type { Observation, SentMessage } from "./check-timeline.types.ts";
import { seconds } from "./check-waiting.policy.ts";

/*
 * The person chose `Wait` on the card written for a message held behind a change of model, with a command in the
 * background that never ends (`check-change-endless.policy.ts`). Nothing may move then. The check holds for the check
 * data's `heldMs`, looks at the run's processes, and only after that look ends what the scenario left. Up to that
 * look: a card with the two ways past the wait was sent after the `Wait`, and is neither withdrawn nor answered; the
 * agent was not given the held message, which has no reply and no result; the change is not answered; and the
 * command runs. The driver witness is dated by the translator, so the message's hand-over is told from the look by
 * time, and everything else by its place before it.
 */

const STAYS = "the card that stays after Wait";
const OPEN = "that card after the hold";
const MESSAGE = "the held message after the hold";
const CHANGE = "the change after the hold";
const COMMAND = "the command after the hold";

/** The cards that stay once the person chose to wait, written for the held message. */
function standingCards(seen: readonly Observation[]): readonly ShownCard[] {
  return shownCards(seen).filter((card) => isStanding(card) && isForHeld(card));
}

/** A card that stays was sent in the hold, and none closed it. */
function staysOpen(hold: readonly Observation[]): Measure {
  const standing = standingCards(hold);
  if (standing.length === 0) {
    const note = "no card with Switch now and Send with was sent after the Wait";
    return counted(OPEN, { verdict: "failed", note });
  }
  const isOpen = standing.some(
    (card) => answerOn(hold, card) === undefined && withdrawalOf(hold, card) === undefined,
  );
  if (!isOpen) {
    return counted(OPEN, { verdict: "failed", note: "withdrawn or answered within the hold" });
  }
  return counted(OPEN, { verdict: "passed", note: "open" });
}

/** The agent was not given the held message before the look, and Desktop had no reply and no result for it. */
function messageHeld(
  { timeline }: Judging,
  input: { readonly later: SentMessage; readonly before: readonly Observation[]; readonly look: Observation },
): Measure {
  const { later, before, look } = input;
  const given = givenAt(timeline, later);
  if (given !== undefined && given < look.at) {
    const note = `given to the agent ${seconds(look.at - given)} before the hold was over`;
    return counted(MESSAGE, { verdict: "failed", note });
  }
  const sent = sentAt(before, later) ?? look.at;
  if (repliedAt(before, { word: later.reply, after: sent }) !== undefined) {
    return counted(MESSAGE, { verdict: "failed", note: `answered ${later.reply} within the hold` });
  }
  if (resultsNaming(before, [later]).length > 0) {
    return counted(MESSAGE, { verdict: "failed", note: "given a result within the hold" });
  }
  return counted(MESSAGE, { verdict: "passed", note: "not given to the agent, no reply, no result" });
}

function changeWaits(before: readonly Observation[], change: SentChange): Measure {
  const isAnswered = requestsOf(change).some(
    ({ request }) => answerSeen(before, request.requestId) !== undefined,
  );
  if (isAnswered) {
    return counted(CHANGE, { verdict: "failed", note: "answered within the hold" });
  }
  return counted(CHANGE, { verdict: "passed", note: "not answered" });
}

function commandRuns(look: Observation): Measure {
  const running = numberField(look.record, "running") ?? 0;
  if (running === 0) {
    return counted(COMMAND, { verdict: "failed", note: "none runs it any more" });
  }
  return counted(COMMAND, { verdict: "passed", note: `${running} running it` });
}

/** What the hold after the person's `Wait` is held to, up to the check's look at the command when it was over. */
function afterWait(judging: Judging, { changed, answer }: Chosen): readonly Measure[] {
  const { timeline, check } = judging;
  const { heldMs } = check.times;
  const after = seenAfter(timeline, answer.sent);
  const start = answer.sent.at;
  const [standing] = standingCards(after);
  const boundMs = check.bounds.answerMs;
  const stays = measured(judging, { name: STAYS, start, end: standing?.shown.at, boundMs });
  const look = after.find(
    ({ source, record }) => source === "processes" && record.command === check.endlessCommand,
  );
  const watchedMs = (look?.at ?? start) - start;
  if (look === undefined || watchedMs < heldMs) {
    const note = `the check watched for ${seconds(watchedMs)} after the Wait, not ${seconds(heldMs)}`;
    return [stays, unanswered(MESSAGE, { boundMs: heldMs, note })];
  }
  const before = timeline.slice(0, timeline.indexOf(look));
  return [
    stays,
    staysOpen(seenAfter(before, answer.sent)),
    messageHeld(judging, { later: changed.later, before, look }),
    changeWaits(before, changed.change),
    commandRuns(look),
  ];
}

/** `Wait`: the message stays held, the change stays unanswered, the command runs, and the card that stays is open. */
function waited(judging: Judging): readonly Measure[] {
  return endlessChange(judging, {
    choice: "wait",
    after: (chosen: Chosen): readonly Measure[] => {
      const { changed, work } = chosen;
      const command = judging.check.endlessCommand;
      return [
        ...afterWait(judging, chosen),
        ...startedOnce(judging, { changed, tasks: work.tasks, command }),
        noErrors(judging, changed),
      ];
    },
  });
}

export { waited };
