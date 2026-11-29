import type { DeliveryStatusResult, SendMessageResult } from "@seatd/protocol/verb-results-messaging";
import type { Look } from "../style/look.policy.ts";
import type { Block } from "../style/rich-line.types.ts";
import { stateWord } from "../style/state-tone.policy.ts";
import { actionBlock, named, textField } from "./action-view.policy.ts";

/** A message the daemon queued for the seat: its id, the one handle on it, and the state it is in. */
export function queuedBlock(input: {
  readonly seat: string;
  readonly result: SendMessageResult;
  readonly look: Look;
}): Block {
  const { seat, result, look } = input;
  return actionBlock({
    look,
    text: ["queued a message for ", named(seat)],
    fields: [textField("message", result.messageId), { label: "state", value: [stateWord(result.state)] }],
  });
}

/** A message `sendMessage --wait` followed until the seat's transcript confirmed it. */
export function deliveredBlock(row: DeliveryStatusResult, look: Look): Block {
  return actionBlock({
    look,
    text: ["delivered a message to ", named(row.recipient)],
    fields: [
      textField("message", row.messageId),
      { label: "state", value: [stateWord(row.state)] },
      textField("attempts", String(row.attempts)),
    ],
  });
}
