import { controlError, controlOk } from "../acp/acp-control-frames.policy.ts";
import { unsupportedReplyOf } from "../acp/acp-desktop-commands.policy.ts";
import { stringField } from "../acp/acp-json.policy.ts";
import type { CodexAsked, CodexState } from "./codex.types.ts";
import { interruptCodexTurn } from "./codex-session-controls.service.ts";

/*
 * Desktop's Send now on a message it already handed to a Codex session: `update_queued_message` with `message_uuid`
 * and `priority: "now"`, answered at once with `response.outcome`. Desktop takes `applied` as done, so `applied` is
 * given exactly when a message is moved. Served as a message sent at priority "now" is (`enqueueCodexUser`):
 * - a message still waiting here goes ahead of the messages waiting before it, never past a control request it was
 *   sent after (`initialize`, a rename, a model or effort change waiting for `initialize`), and Codex's running turn
 *   is stopped for it (`turn/interrupt`), so Codex is given it next: `applied`;
 * - a message Codex was already given, one withdrawn, and one this session never held have nothing more to do here:
 *   `too_late`.
 * A request for any other change is refused as one this session does not serve, saying what it serves.
 */

const APPLIED = "applied";
const TOO_LATE = "too_late";
const SERVED_KEYS: ReadonlySet<string> = new Set(["subtype", "message_uuid", "priority"]);

/** Moves the waiting message at `at` ahead of the messages before it, behind the control requests before it. */
function moveAheadOfMessages(state: CodexState, at: number): void {
  const [waiting] = state.queued.splice(at, 1);
  if (waiting === undefined) {
    return;
  }
  const lastControl = state.queued.slice(0, at).findLastIndex((entry) => entry.kind === "control");
  state.queued.splice(lastControl + 1, 0, waiting);
}

function sendCodexMessageNow(state: CodexState, { requestId, request }: CodexAsked): void {
  const uuid = stringField(request, "message_uuid");
  if (uuid === undefined || uuid.length === 0) {
    state.deps.writeLine(
      controlError(requestId, "update_queued_message: message_uuid must be a non-empty string"),
    );
    return;
  }
  const isOtherChange =
    stringField(request, "priority") !== "now" || Object.keys(request).some((key) => !SERVED_KEYS.has(key));
  if (isOtherChange) {
    state.deps.writeLine(
      unsupportedReplyOf(
        requestId,
        'update_queued_message is not offered on codex for this change: it serves only priority "now" (Send now)',
      ),
    );
    return;
  }
  const at = state.queued.findIndex((entry) => entry.kind === "user" && entry.uuid === uuid);
  if (at === -1) {
    state.deps.writeLine(controlOk(requestId, { outcome: TOO_LATE }));
    return;
  }
  moveAheadOfMessages(state, at);
  if (state.isTurnRunning) {
    interruptCodexTurn(state);
  }
  state.deps.writeLine(controlOk(requestId, { outcome: APPLIED }));
}

export { sendCodexMessageNow };
