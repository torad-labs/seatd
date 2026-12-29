import { controlCancelRequest, controlError, controlOk } from "../acp/acp-control-frames.policy.ts";
import { errorResultFrame, sessionStateChangedFrame } from "../acp/acp-frames.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { seatLineOf } from "./pipe-open-turn.policy.ts";
import { endTurn, isLedgerOpen, type Ledger } from "./pipe-open-turn-inputs.service.ts";
import { type ClosingWords, unstartedWords } from "./pipe-open-turn-words.policy.ts";
import type { StdoutRelay } from "./pipe-stdout-relay.service.ts";

/*
 * Closes for Desktop what a stopped program left open in its ledger (`pipe-open-turn-ledger.service.ts`): the lines
 * it owed, the requests it never answered, its own requests, and a turn still open.
 */

const INTERRUPT_SUBTYPE = "interrupt";

/** The answer Desktop gets for a request the stopped program left: an interrupt did stop the turn; the rest failed. */
function answerOf(requestId: string, subtype: string, error: string): JsonRecord {
  if (subtype === INTERRUPT_SUBTYPE) {
    return controlOk(requestId);
  }
  return controlError(requestId, error);
}

/** Writes what `ledger`'s program owes Desktop, if it still owes it. */
function payOwedOf(stdout: StdoutRelay, ledger: Ledger): void {
  for (const line of ledger.owed.splice(0)) {
    stdout.insertLine(line);
  }
}

function settleControls(stdout: StdoutRelay, ledger: Ledger, error: string): void {
  for (const { requestId, subtype } of ledger.desktopAsked.values()) {
    stdout.insertUnanswered(JSON.stringify(answerOf(requestId, subtype, error)));
  }
  for (const requestId of ledger.programAsked) {
    stdout.insertLine(JSON.stringify(controlCancelRequest(requestId)));
  }
  ledger.desktopAsked.clear();
  ledger.programAsked.clear();
}

function closeOut(
  stdout: StdoutRelay,
  ledger: Ledger,
  closing: { uuid(): string; readonly words: ClosingWords },
): void {
  const { uuid, words } = closing;
  payOwedOf(stdout, ledger);
  settleControls(stdout, ledger, words.unanswered);
  if (!isLedgerOpen(ledger)) {
    return;
  }
  endTurn(ledger);
  const context = { sessionId: stdout.sessionId() ?? "", uuid };
  stdout.insertLine(JSON.stringify(errorResultFrame(context, words.turn)));
  stdout.insertLine(JSON.stringify(sessionStateChangedFrame(context, "idle")));
}

/** Answers Desktop's request `line` with an error saying `reason`; a line that asks nothing is answered nothing. */
function refuseRequest(stdout: StdoutRelay, line: string, reason: string): void {
  const asked = seatLineOf(line);
  if (asked.kind === "request") {
    stdout.insertLine(JSON.stringify(controlError(asked.requestId, reason)));
  }
}

function emitFailedSwitchError(
  stdout: StdoutRelay,
  failedSwitch: { readonly line: string; readonly model: string },
): void {
  const { unanswered } = unstartedWords(failedSwitch.model, "modelChange");
  refuseRequest(stdout, failedSwitch.line, unanswered);
}

export { closeOut, emitFailedSwitchError, payOwedOf, refuseRequest, settleControls };
