import type { JsonValue } from "./json-value.types.ts";
import { ok, type ParseResult } from "./protocol-result.ts";
import { objectOf, requireString } from "./result-field-readers.ts";

/*
 * `withdrawMessage {messageId}`: its sender, or the host, takes back a `sendMessage` nothing was sent of yet. A daemon
 * without it answers the verb as an unknown one, so a client reads the capability before it asks.
 */

const WITHDRAW_MESSAGE_CAPABILITY = "message-withdrawal-v1";
const WITHDRAW_MESSAGE_VERB = "withdrawMessage";

interface WithdrawMessageResult {
  readonly messageId: string;
}

function readWithdrawMessageResult(value: JsonValue): ParseResult<WithdrawMessageResult> {
  const result = objectOf(value);
  if (!result.ok) {
    return result;
  }
  const messageId = requireString(result.value, "messageId");
  if (!messageId.ok) {
    return messageId;
  }
  return ok({ messageId: messageId.value });
}

export type { WithdrawMessageResult };
export { readWithdrawMessageResult, WITHDRAW_MESSAGE_CAPABILITY, WITHDRAW_MESSAGE_VERB };
