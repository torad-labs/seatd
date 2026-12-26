import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * The person at Desktop's cards in the product check (`_acp-stop-scene.ts`): each card is answered as it is shown, so
 * no scenario waits on one.
 */

/**
 * What the person picks on the launcher's own card about a change that would end what still runs: its last choice,
 * which makes the change now. An ordinary call's input asks nothing.
 */
function picksIn(input: JsonRecord): JsonRecord {
  const picked = arrayField(input, "questions")
    .filter(isJsonRecord)
    .map((asked) => {
      const now = arrayField(asked, "options").filter(isJsonRecord).at(-1);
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
function decisionOn(input: JsonRecord): JsonRecord {
  if (isStopQuestion(input)) {
    return { behavior: "deny", message: "Skipped." };
  }
  return { behavior: "allow", updatedInput: picksIn(input) };
}

/**
 * Desktop's answer to a card, and nothing for any other frame. The person allows every call, once, and has a change
 * made now.
 */
function answerToCard(frame: JsonRecord): JsonRecord | undefined {
  const request = recordField(frame, "request");
  if (frame.type !== "control_request" || request?.subtype !== "can_use_tool") {
    return undefined;
  }
  const response = wireObject([
    ["subtype", "success"],
    ["request_id", stringField(frame, "request_id") ?? ""],
    ["response", decisionOn(recordField(request, "input") ?? {})],
  ]);
  return { type: "control_response", response };
}

export { answerToCard };
