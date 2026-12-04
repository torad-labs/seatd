import type { DesktopRecord, DesktopTurnFrames } from "./pipe-desktop.port.ts";
import { seatLineOf } from "./pipe-open-turn.policy.ts";
import { type ClosingWords, unstartedWords } from "./pipe-open-turn-words.policy.ts";
import type { StdoutRelay } from "./pipe-stdout-relay.service.ts";

/*
 * What one program under a Desktop pipe seat has open with Desktop (`pipe-open-turn.service.ts`), read from its lines
 * in both directions, and how the launcher closes it when the program is stopped: what the program owes Desktop first,
 * then Desktop's unanswered requests, the program's own requests, and an open turn.
 */

const INTERRUPT_SUBTYPE = "interrupt";

/** What one program under the seat has open with Desktop. */
interface Ledger {
  isTurnOpen: boolean;
  /** Desktop's requests to the program, by id, with each one's subtype. */
  readonly desktopAsked: Map<string, string>;
  /** The program's requests to Desktop, by id. */
  readonly programAsked: Set<string>;
  /** Lines Desktop is owed for what this program was started to finish, written once, by whoever comes first. */
  readonly owed: string[];
}

function newLedger(): Ledger {
  return { isTurnOpen: false, desktopAsked: new Map(), programAsked: new Set(), owed: [] };
}

function readOutput(ledger: Ledger, line: string): void {
  const read = seatLineOf(line);
  if (read.kind === "turn") {
    ledger.isTurnOpen = true;
  } else if (read.kind === "result") {
    ledger.isTurnOpen = false;
  } else if (read.kind === "request") {
    ledger.programAsked.add(read.requestId);
  } else if (read.kind === "response") {
    ledger.desktopAsked.delete(read.requestId);
  } else if (read.kind === "cancel") {
    ledger.programAsked.delete(read.requestId);
  }
}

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

function closeOut(
  stdout: StdoutRelay,
  ledger: Ledger,
  closing: { uuid(): string; readonly words: ClosingWords; readonly frames: DesktopTurnFrames },
): void {
  const { uuid, words, frames } = closing;
  payOwedOf(stdout, ledger);
  for (const [requestId, subtype] of ledger.desktopAsked) {
    stdout.insertLine(JSON.stringify(answerOf(frames, { requestId, subtype, error: words.unanswered })));
  }
  for (const requestId of ledger.programAsked) {
    stdout.insertLine(JSON.stringify(frames.controlCancelRequest(requestId)));
  }
  ledger.desktopAsked.clear();
  ledger.programAsked.clear();
  if (!ledger.isTurnOpen) {
    return;
  }
  ledger.isTurnOpen = false;
  const context = { sessionId: stdout.sessionId() ?? "", uuid };
  stdout.insertLine(JSON.stringify(frames.errorResultFrame(context, words.turn)));
  stdout.insertLine(JSON.stringify(frames.sessionStateChangedFrame(context, "idle")));
}

function emitFailedSwitchError(
  stdout: StdoutRelay,
  frames: DesktopTurnFrames,
  failedSwitch: { readonly line: string; readonly model: string },
): void {
  const asked = seatLineOf(failedSwitch.line);
  if (asked.kind === "request") {
    const error = unstartedWords(failedSwitch.model, "modelChange").unanswered;
    stdout.insertLine(JSON.stringify(frames.controlError(asked.requestId, error)));
  }
}

export type { Ledger };
export { closeOut, emitFailedSwitchError, newLedger, payOwedOf, readOutput };
