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

/**
 * Desktop's answer to a card, and nothing for any other frame. The person allows every call, once, and chooses how pending changes should proceed.
 */
function answerToCard(frame: JsonRecord, choice = "Cancel changes"): JsonRecord | undefined {
  const request = recordField(frame, "request");
  if (frame.type !== "control_request" || request?.subtype !== "can_use_tool") {
    return undefined;
  }
  const response = wireObject([
    ["subtype", "success"],
    ["request_id", stringField(frame, "request_id") ?? ""],
    ["response", decisionOn(recordField(request, "input") ?? {}, choice)],
  ]);
  return { type: "control_response", response };
}

export { answerToCard };
