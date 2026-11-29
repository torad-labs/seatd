import { isJsonRecord } from "#kernel/json-shape.ts";

const PROCESS_START = /^[1-9]\d*$/u;
function fields(value: unknown): value is Record<string, unknown> {
  return isJsonRecord(value);
}
/**
 * A peer's frame id is separate from the receiver's queue/row ids and from quoted text. The receiver's harness writes
 * the frame's origin on the user record of the turn it begins, on the attachment of a command it queues, or, for a
 * frame it queues mid-turn, on its queue's enqueue: each says the frame reached the receiver.
 */
export function hasNativePeerReceipt(value: unknown, messageId: string): boolean {
  if (!fields(value) || messageId.length === 0) {
    return false;
  }
  let origin: unknown;
  if (value.type === "user") {
    ({ origin } = value);
  } else if (value.type === "queue-operation" && value.operation === "enqueue") {
    ({ origin } = value);
  } else if (
    value.type === "attachment" &&
    fields(value.attachment) &&
    value.attachment.type === "queued_command"
  ) {
    ({ origin } = value.attachment);
  }
  return (
    fields(origin) &&
    origin.kind === "peer" &&
    origin.msg_id === messageId &&
    typeof origin.verifiedPeerPid === "number" &&
    Number.isSafeInteger(origin.verifiedPeerPid) &&
    origin.verifiedPeerPid > 0 &&
    typeof origin.verifiedPeerProcStart === "string" &&
    PROCESS_START.test(origin.verifiedPeerProcStart)
  );
}
