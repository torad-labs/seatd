import type { ProductWorld } from "./_acp-product-world.adapter.ts";
import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * The person at Desktop's cards in the product check (`_acp-stop-scene.ts`): each card is answered as it is shown, so
 * no scenario waits on one.
 */

/**
 * Pick the requested choice by its label. Older cards without that choice default to the last option.
 */
function picksIn(input: JsonRecord, choice: string): JsonRecord {
  const picked = arrayField(input, "questions")
    .filter(isJsonRecord)
    .map((asked) => {
      const options = arrayField(asked, "options").filter(isJsonRecord);
      const now = options.find((entry) => entry.label === choice) ?? options.at(-1);
      return [stringField(asked, "question") ?? "", stringField(now, "label") ?? ""] as const;
    });
  if (picked.length === 0) {
    return input;
  }
  return { ...input, answers: Object.fromEntries(picked) };
}

const WAIT = "Wait";

/** The choice that tells a card asking what is to happen to a command a Stop did not end. */
const LEAVE = "Leave it running";

/** Whether the card asks what is to happen to a command a Stop did not end. */
function isStopQuestion(input: JsonRecord): boolean {
  return arrayField(input, "questions")
    .filter(isJsonRecord)
    .flatMap((asked) => arrayField(asked, "options"))
    .some((option) => isJsonRecord(option) && option.label === LEAVE);
}

/** Their answer to a card. A Stop's question they close with no choice, so it comes to what the Stop found. */
function decisionOn(input: JsonRecord, choice: string): JsonRecord {
  if (isStopQuestion(input)) {
    return { behavior: "deny", message: "Skipped." };
  }
  return { behavior: "allow", updatedInput: picksIn(input, choice) };
}

/** Whether the card is the one that stays while a change waits: the ways past the wait, and no "Wait". */
function isStandingCard(input: JsonRecord): boolean {
  const labels = arrayField(input, "questions")
    .filter(isJsonRecord)
    .flatMap((asked) => arrayField(asked, "options"))
    .filter(isJsonRecord)
    .map((option) => stringField(option, "label"));
  return labels.includes("Switch now") && !labels.includes(WAIT);
}

/**
 * Desktop's answer to a card, and nothing for any other frame. The person allows every call, once, and chooses how
 * pending changes should proceed: "Wait", "Switch now", or "Keep", the card's last choice, which drops them. Having
 * chosen to wait, they leave the card that stays unanswered.
 */
function answerToCard(frame: JsonRecord, choice = "Keep"): JsonRecord | undefined {
  const request = recordField(frame, "request");
  if (frame.type !== "control_request" || request?.subtype !== "can_use_tool") {
    return undefined;
  }
  if (choice === WAIT && isStandingCard(recordField(request, "input") ?? {})) {
    return undefined;
  }
  const response = wireObject([
    ["subtype", "success"],
    ["request_id", stringField(frame, "request_id") ?? ""],
    ["response", decisionOn(recordField(request, "input") ?? {}, choice)],
  ]);
  return { type: "control_response", response };
}

/** How many cards Desktop was sent in `frames`. */
function cardsShown(frames: readonly JsonRecord[]): number {
  return frames.filter(
    (frame) => frame.type === "control_request" && recordField(frame, "request")?.subtype === "can_use_tool",
  ).length;
}

/** The cards that stay while a change waits, among `frames`, oldest first. */
function standingCardsIn(frames: readonly JsonRecord[]): JsonRecord[] {
  return frames.filter((frame) => {
    const request = recordField(frame, "request");
    const isCard = frame.type === "control_request" && request?.subtype === "can_use_tool";
    return isCard && isStandingCard(recordField(request, "input") ?? {});
  });
}

/** Desktop's answer to a card the person put aside by writing a message: their words, which are none of its choices. */
function asideAnswerTo(card: JsonRecord): JsonRecord {
  const input = recordField(recordField(card, "request"), "input") ?? {};
  const answers = arrayField(input, "questions")
    .filter(isJsonRecord)
    .map((asked) => [stringField(asked, "question") ?? "", "What is it doing?"] as const);
  const response = wireObject([
    ["subtype", "success"],
    ["request_id", stringField(card, "request_id") ?? ""],
    ["response", { behavior: "allow", updatedInput: { ...input, answers: Object.fromEntries(answers) } }],
  ]);
  return { type: "control_response", response };
}

/** The times a card that was put aside is shown once more by itself. */
const SHOWN_AGAIN = 3;

/**
 * The person puts the card that stays aside until it is no longer shown by itself, as Desktop does for them with
 * their words when they write on: each time before, it came back, so the ways past the wait stayed within reach, and
 * then a line says what waits and how to go on. How many times it came back.
 */
async function putAsideUntilTold(world: Pick<ProductWorld, "frames" | "send" | "until">): Promise<number> {
  const shown = (): JsonRecord[] => standingCardsIn(world.frames);
  await world.until({ what: "the card for the held message", settled: () => shown().length > 1 });
  const before = shown().length;
  for (const again of Array.from({ length: SHOWN_AGAIN }, (_, at) => at + 1)) {
    world.send(asideAnswerTo(shown().at(-1) ?? {}));
    await world.until({
      what: `the card shown again (${again})`,
      settled: () => shown().length === before + again,
    });
  }
  world.send(asideAnswerTo(shown().at(-1) ?? {}));
  const isToldTheWay = (): boolean =>
    world.frames.some((frame) => JSON.stringify(frame).includes('To go on, send \\"switch now\\"'));
  await world.until({ what: "the line that says how to go on", settled: isToldTheWay });
  return shown().length - before;
}

export { answerToCard, cardsShown, putAsideUntilTold, SHOWN_AGAIN };
