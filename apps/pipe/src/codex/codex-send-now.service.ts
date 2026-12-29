import { controlError, controlOk } from "../acp/acp-control-frames.policy.ts";
import { unsupportedReplyOf } from "../acp/acp-desktop-commands.policy.ts";
import { stringField } from "../acp/acp-json.policy.ts";
import type { CodexAsked, CodexState } from "./codex.types.ts";
import { stopForSentNow } from "./codex-interrupt.service.ts";
import { codexRequestNameOf } from "./codex-request-decisions.policy.ts";

/*
 * Desktop's Send now on a message it already handed to a Codex session (`update_queued_message` with `message_uuid`
 * and `priority: "now"`), and a message Desktop sends at priority "now". Desktop takes `applied` as done and `too_late`
 * as final; any other answer makes it withdraw and send the message again on its own (Claude Desktop's
 * `sendSteeredNow`: `c!=="too_late"&&r(!0)`), so these are the only two given. A request for any other change is refused
 * as one this session does not serve, saying what it serves.
 */

const APPLIED = "applied";
const TOO_LATE = "too_late";
/** What Send now carries besides the request's name. */
const SEND_NOW_FIELDS: ReadonlySet<string> = new Set(["message_uuid", "priority"]);

/**
 * Moves the waiting message at `at` ahead of the messages before it. The requests before it go with it, in their order
 * and still ahead of it: it never goes ahead of a request the person made before writing it.
 */
function moveAheadOfMessages(state: CodexState, at: number): void {
  const waiting = state.queued.splice(at, 1);
  const ahead = state.queued.splice(0, at);
  state.queued.unshift(
    ...ahead.filter((entry) => entry.kind === "control"),
    ...waiting,
    ...ahead.filter((entry) => entry.kind === "user"),
  );
}

/**
 * Sends message `uuid` now, and returns Desktop's answer. One no longer waiting changes nothing. A waiting one becomes
 * the next message Codex is given, and the message in hand, if any, is stopped for it: at once when Codex has said
 * `turn/started` for its turn, else as soon as it does (`codex-interrupt.service.ts`). Until then `uuid` owes that stop,
 * and withdrawing it takes the stop back (`withdrawSentNow`).
 */
function sendCodexMessageNowByUuid(state: CodexState, uuid: string): typeof APPLIED | typeof TOO_LATE {
  const at = state.queued.findIndex((entry) => entry.kind === "user" && entry.uuid === uuid);
  if (at === -1) {
    return TOO_LATE;
  }
  moveAheadOfMessages(state, at);
  state.inFlight?.sentNowAhead.add(uuid);
  stopForSentNow(state);
  return APPLIED;
}

function sendCodexMessageNow(state: CodexState, { requestId, request }: CodexAsked): void {
  const uuid = stringField(request, "message_uuid");
  if (uuid === undefined || uuid.length === 0) {
    state.deps.writeLine(
      controlError(requestId, "update_queued_message: message_uuid must be a non-empty string"),
    );
    return;
  }
  const naming = codexRequestNameOf(request);
  let fields: readonly string[] = [];
  if (naming.kind === "named") {
    ({ fields } = naming);
  }
  if (stringField(request, "priority") !== "now" || fields.some((field) => !SEND_NOW_FIELDS.has(field))) {
    state.deps.writeLine(
      unsupportedReplyOf(
        requestId,
        'update_queued_message is not offered on codex for this change: it serves only priority "now" (Send now)',
      ),
    );
    return;
  }
  state.deps.writeLine(controlOk(requestId, { outcome: sendCodexMessageNowByUuid(state, uuid) }));
}

export { sendCodexMessageNow, sendCodexMessageNowByUuid };
