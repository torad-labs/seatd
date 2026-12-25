import type { DeliveryStatusResult, SendMessageResult } from "@seatd/protocol/verb-results-messaging";
import type { Look } from "../style/look.policy.ts";
import type { Block } from "../style/rich-line.types.ts";
import { stateWord } from "../style/state-tone.policy.ts";
import { actionBlock, named, textField } from "./action-view.policy.ts";

/**
 * A message the daemon accepted for the seat: its id, the one handle on it, the state it is in, and where its
 * verdict is read. Accepted is not delivered: the message can still fail at the seat, so the line never says sent.
 */
export function queuedBlock(input: {
  readonly seat: string;
  readonly result: SendMessageResult;
  readonly look: Look;
}): Block {
  const { seat, result, look } = input;
  return actionBlock({
    look,
    text: ["accepted a message for ", named(seat), "; not delivered yet"],
    fields: [
      textField("message", result.messageId),
      { label: "state", value: [stateWord(result.state)] },
      textField("verdict", `seatd delivery-status ${result.messageId}`),
    ],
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

/** A message taken back before anything of it was sent. */
export function withdrawnBlock(messageId: string, look: Look): Block {
  return actionBlock({
    look,
    text: ["withdrew a message; nothing of it was sent"],
    fields: [textField("message", messageId)],
  });
}
