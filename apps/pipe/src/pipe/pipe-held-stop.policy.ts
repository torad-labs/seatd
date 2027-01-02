import { parseJsonRecordLine, stringField } from "../acp/acp-json.policy.ts";
import { stoppedResultFieldsOf } from "../acp/acp-stop-reason.policy.ts";
import { isTypedTurn, queuedOriginOf } from "../acp/acp-typed-turn.policy.ts";
import { seatLineOf } from "./pipe-open-turn.policy.ts";

/*
 * Stop for a message the launcher holds while a model switch is in progress (#119,
 * `pipe-model-switch-wait.service.ts`). The pure part: which line is a Stop, which held line is a message the person
 * typed, and the result Desktop is given for it, as the translator gives one for a message `agy` was never given
 * (`acp-stop-unsent.service.ts`): a stopped turn's result (`acp-stop-reason.policy.ts`), with no usage, since no
 * program ran it, in the shape the launcher's own results take (`pipe-clear.policy.ts`).
 */

const INTERRUPT_SUBTYPE = "interrupt";

/** Whether `line` is Desktop's Stop: its `interrupt` request. */
function isStopLine(line: string): boolean {
  const asked = seatLineOf(line);
  return asked.kind === "request" && asked.subtype === INTERRUPT_SUBTYPE;
}

/**
 * The uuid of the message `line` when the person typed it: not a peer's, not a `seatd` inbox delivery, not one Desktop
 * sends on its own (`isTypedTurn`), and one Desktop can match a result to. Undefined for any other line.
 */
function typedMessageUuidOf(line: string): string | undefined {
  const record = parseJsonRecordLine(line);
  if (
    record === undefined ||
    stringField(record, "type") !== "user" ||
    record.seatdInbox === true ||
    !isTypedTurn({ origin: queuedOriginOf(record) })
  ) {
    return undefined;
  }
  return stringField(record, "uuid");
}

/** The result that tells Desktop its message `userMessageUuid` was stopped before any program was given it. */
function stoppedResultLine(ids: {
  readonly userMessageUuid: string;
  readonly sessionId: string;
  readonly uuid: string;
}): string {
  const stopped = stoppedResultFieldsOf({ error: undefined, isToolCut: false });
  return JSON.stringify(
    Object.fromEntries([
      ["type", "result"],
      ["subtype", stopped.subtype],
      ["is_error", stopped.isError],
      ["duration_ms", 0],
      ["duration_api_ms", 0],
      ["num_turns", 0],
      ["result", ""],
      ["errors", stopped.errors],
      ["stop_reason", stopped.stopReason],
      ["terminal_reason", stopped.terminalReason],
      ["total_cost_usd", 0],
      ["user_message_uuid", ids.userMessageUuid],
      ["uuid", ids.uuid],
      ["session_id", ids.sessionId],
    ]),
  );
}

export { isStopLine, stoppedResultLine, typedMessageUuidOf };
