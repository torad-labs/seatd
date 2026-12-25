import type { DesktopRecord, DesktopTurnFrames } from "./pipe-desktop.port.ts";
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
function answerOf(
  frames: DesktopTurnFrames,
  answer: { readonly requestId: string; readonly subtype: string; readonly error: string },
): DesktopRecord {
  const { requestId, subtype, error } = answer;
  if (subtype === INTERRUPT_SUBTYPE) {
    return frames.controlOk(requestId);
  }
  return frames.controlError(requestId, error);
}

/** Writes what `ledger`'s program owes Desktop, if it still owes it. */
function payOwedOf(stdout: StdoutRelay, ledger: Ledger): void {
  for (const line of ledger.owed.splice(0)) {
    stdout.insertLine(line);
  }
}

function settleControls(stdout: StdoutRelay, ledger: Ledger, frames: DesktopTurnFrames, error: string): void {
  for (const { requestId, subtype } of ledger.desktopAsked.values()) {
    stdout.insertUnanswered(JSON.stringify(answerOf(frames, { requestId, subtype, error })));
  }
  for (const requestId of ledger.programAsked) {
    stdout.insertLine(JSON.stringify(frames.controlCancelRequest(requestId)));
  }
  ledger.desktopAsked.clear();
  ledger.programAsked.clear();
}

function closeOut(
  stdout: StdoutRelay,
  ledger: Ledger,
  closing: { uuid(): string; readonly words: ClosingWords; readonly frames: DesktopTurnFrames },
): void {
  const { uuid, words, frames } = closing;
  payOwedOf(stdout, ledger);
  settleControls(stdout, ledger, frames, words.unanswered);
  if (!isLedgerOpen(ledger)) {
    return;
  }
  endTurn(ledger);
  const context = { sessionId: stdout.sessionId() ?? "", uuid };
  stdout.insertLine(JSON.stringify(frames.errorResultFrame(context, words.turn)));
  stdout.insertLine(JSON.stringify(frames.sessionStateChangedFrame(context, "idle")));
}

/** Answers Desktop's request `line` with an error saying `reason`; a line that asks nothing is answered nothing. */
function refuseRequest(stdout: StdoutRelay, frames: DesktopTurnFrames, line: string, reason: string): void {
  const asked = seatLineOf(line);
  if (asked.kind === "request") {
    stdout.insertLine(JSON.stringify(frames.controlError(asked.requestId, reason)));
  }
}

function emitFailedSwitchError(
  stdout: StdoutRelay,
  frames: DesktopTurnFrames,
  failedSwitch: { readonly line: string; readonly model: string },
): void {
  const { unanswered } = unstartedWords(failedSwitch.model, "modelChange");
  refuseRequest(stdout, frames, failedSwitch.line, unanswered);
}

export { closeOut, emitFailedSwitchError, payOwedOf, refuseRequest, settleControls };
