import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { messageSent, seenAfter } from "./check-events.policy.ts";
import type { Observation, SentMessage } from "./check-timeline.types.ts";

/*
 * The card Desktop is sent while a change of model, effort or folder waits for the agent's work to end, and the
 * person's part in it, which the check plays. The card is one question with a choice labelled `Switch now`. Until the
 * person chose to wait it offers `Wait` first, and its last choice drops the change: `Keep current settings`, or, once
 * a message is held behind the change, `Send with` and the model in force. It is closed by the person's answer, which
 * gives the card's own input back with the label picked, or withdrawn by the translator, which cancels its request.
 */

const WAIT = "Wait";
const SWITCH_NOW = "Switch now";
const SEND_WITH = "Send with ";

/**
 * What the person does with the card written for a message held behind a change: wait, switch now, or send the message
 * with the model in force. Each leaves the card written before a message was held unanswered.
 */
type CardChoice = "wait" | "switchNow" | "sendHeld";

/** A change's card, as Desktop is sent it. */
interface ChangeCard {
  readonly requestId: string;
  readonly question: string;
  /** Its choices' labels, in the order shown. */
  readonly labels: readonly string[];
}

/** A change's card on a run's timeline. */
interface ShownCard extends ChangeCard {
  readonly shown: Observation;
}

/** The person's answer to a card: the label picked, and the line that said so. */
interface CardAnswer {
  readonly label: string | undefined;
  readonly sent: Observation;
}

/** The one question a card asks, as its request holds it. */
function askedOf(record: JsonRecord): JsonRecord | undefined {
  const input = recordField(recordField(record, "request"), "input");
  return arrayField(input, "questions").find(isJsonRecord);
}

/** The card a request of the translator's shows, when it is a change's. */
function changeCardOf(record: JsonRecord): ChangeCard | undefined {
  const requestId = stringField(record, "request_id");
  if (requestId === undefined || recordField(record, "request")?.subtype !== "can_use_tool") {
    return undefined;
  }
  const asked = askedOf(record);
  const labels = arrayField(asked, "options")
    .filter(isJsonRecord)
    .map((option) => stringField(option, "label") ?? "");
  if (!labels.includes(SWITCH_NOW)) {
    return undefined;
  }
  return { requestId, question: stringField(asked, "question") ?? "", labels };
}

/** Whether the card was written for a message held behind the change. */
function isForHeld(card: ChangeCard): boolean {
  return card.labels.some((label) => label.startsWith(SEND_WITH));
}

/** Whether the card is the one that stays once the person chose to wait: the ways past the wait, and no `Wait`. */
function isStanding(card: ChangeCard): boolean {
  return !card.labels.includes(WAIT);
}

/** The label of the choice that drops the change: the card's last. */
function dropLabelOf(card: ChangeCard): string | undefined {
  return card.labels.at(-1);
}

/**
 * The label the person picks on `card`; nothing when they leave it unanswered. With no `choice` they wait, on a card
 * that offers it, and leave the card that stays.
 */
function pickOn(card: ChangeCard, choice: CardChoice | undefined): string | undefined {
  const wait = card.labels.find((label) => label === WAIT);
  if (choice === undefined) {
    return wait;
  }
  if (!isForHeld(card)) {
    return undefined;
  }
  if (choice === "wait") {
    return wait;
  }
  if (choice === "switchNow") {
    return SWITCH_NOW;
  }
  return dropLabelOf(card);
}

/** Which choice a label is. */
function choiceOf(label: string | undefined): CardChoice | undefined {
  if (label === WAIT) {
    return "wait";
  }
  if (label === SWITCH_NOW) {
    return "switchNow";
  }
  if (label?.startsWith(SEND_WITH) === true) {
    return "sendHeld";
  }
  return undefined;
}

/** Desktop's answer that picks `label` on the card `record` shows: the card's input back, with the answer. */
function answerTo(record: JsonRecord, label: string): JsonRecord {
  const input = recordField(recordField(record, "request"), "input") ?? {};
  const answers = Object.fromEntries([[stringField(askedOf(record), "question") ?? "", label]]);
  return {
    type: "control_response",
    response: {
      subtype: "success",
      ...wireObject([["request_id", record.request_id ?? null]]),
      response: { behavior: "allow", updatedInput: { ...input, answers } },
    },
  };
}

/** Desktop's answer that drops the change `card` is of: its last choice. */
function dropOn(card: ShownCard): JsonRecord {
  return answerTo(card.shown.record, dropLabelOf(card) ?? "");
}

/** Every change's card Desktop was sent, in order. */
function shownCards(timeline: readonly Observation[]): readonly ShownCard[] {
  return timeline.flatMap((shown) => {
    if (shown.source !== "desktopOut") {
      return [];
    }
    const card = changeCardOf(shown.record);
    if (card === undefined) {
      return [];
    }
    return [{ ...card, shown }];
  });
}

/** The person's answer to the card, when it was given one. */
function answerOn(timeline: readonly Observation[], card: ChangeCard): CardAnswer | undefined {
  const sent = timeline.find(
    ({ source, record }) =>
      source === "desktopIn" &&
      record.type === "control_response" &&
      stringField(recordField(record, "response"), "request_id") === card.requestId,
  );
  if (sent === undefined) {
    return undefined;
  }
  const allowed = recordField(recordField(sent.record, "response"), "response");
  const answers = recordField(recordField(allowed, "updatedInput"), "answers");
  return { label: stringField(answers, card.question), sent };
}

/** The translator withdrawing the card, when it did. */
function withdrawalOf(timeline: readonly Observation[], card: ChangeCard): Observation | undefined {
  return timeline.find(
    ({ source, record }) =>
      source === "desktopOut" &&
      record.type === "control_cancel_request" &&
      record.request_id === card.requestId,
  );
}

/** The person's first answer on a card written for `later`, the message held behind the change. */
function heldChoice(timeline: readonly Observation[], later: SentMessage): CardAnswer | undefined {
  const sent = messageSent(timeline, later);
  if (sent === undefined) {
    return undefined;
  }
  return shownCards(seenAfter(timeline, sent))
    .filter(isForHeld)
    .map((card) => answerOn(timeline, card))
    .find((answer) => answer !== undefined);
}

export type { CardAnswer, CardChoice, ShownCard };
export {
  answerOn,
  answerTo,
  changeCardOf,
  choiceOf,
  dropOn,
  heldChoice,
  isForHeld,
  isStanding,
  pickOn,
  shownCards,
  withdrawalOf,
};
