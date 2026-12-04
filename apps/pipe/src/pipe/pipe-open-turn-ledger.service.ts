import type { DesktopRecord, DesktopTurnFrames } from "./pipe-desktop.port.ts";
import { seatLineOf } from "./pipe-open-turn.policy.ts";
import { type ClosingWords, unstartedWords } from "./pipe-open-turn-words.policy.ts";
import type { StdoutRelay } from "./pipe-stdout-relay.service.ts";

/*
 * What one program under a Desktop pipe seat has open with Desktop (`pipe-open-turn.service.ts`), read from its lines
 * in both directions, and how the launcher closes it when the program is stopped: what the program owes Desktop first,
 * then Desktop's unanswered requests, the program's own requests, and an open turn. A turn that user messages opened
 * and the program has not started closes when each of them is withdrawn, since no `result` comes for one.
 */

const INTERRUPT_SUBTYPE = "interrupt";

/** What one program under the seat has open with Desktop. */
interface Ledger {
  isTurnOpen: boolean;
  /** Whether the program wrote a line of the open turn, so it runs it and its `result` ends it. */
  isTurnStarted: boolean;
  /** The user messages that opened the turn before the program started it, by uuid ("" for one without). */
  readonly unstarted: Set<string>;
  /** Desktop's requests to the program, by id, with each one's subtype. */
  readonly desktopAsked: Map<string, string>;
  /** The program's requests to Desktop, by id. */
  readonly programAsked: Set<string>;
  /** Lines Desktop is owed for what this program was started to finish, written once, by whoever comes first. */
  readonly owed: string[];
}

function newLedger(): Ledger {
  return {
    isTurnOpen: false,
    isTurnStarted: false,
    unstarted: new Set(),
    desktopAsked: new Map(),
    programAsked: new Set(),
    owed: [],
  };
}

function endTurn(ledger: Ledger): void {
  ledger.isTurnOpen = false;
  ledger.isTurnStarted = false;
  ledger.unstarted.clear();
}

/** A user message went to the program: it opens a turn, or joins the open one. */
function openTurn(ledger: Ledger, uuid: string | undefined): void {
  if (!ledger.isTurnStarted) {
    ledger.unstarted.add(uuid ?? "");
  }
  ledger.isTurnOpen = true;
}

/** A message withdrawn before the program started it owes no `result`: the turn it alone kept open is over. */
function withdraw(ledger: Ledger, uuid: string): void {
  if (ledger.unstarted.delete(uuid) && ledger.unstarted.size === 0 && !ledger.isTurnStarted) {
    endTurn(ledger);
  }
}

function readOutput(ledger: Ledger, line: string): void {
  const read = seatLineOf(line);
  if (read.kind === "turn") {
    ledger.isTurnOpen = true;
    ledger.isTurnStarted = true;
    ledger.unstarted.clear();
  } else if (read.kind === "result") {
    endTurn(ledger);
  } else if (read.kind === "request") {
    ledger.programAsked.add(read.requestId);
  } else if (read.kind === "response") {
    ledger.desktopAsked.delete(read.requestId);
    if (read.withdrawn !== undefined) {
      withdraw(ledger, read.withdrawn);
    }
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
  endTurn(ledger);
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
export { closeOut, emitFailedSwitchError, endTurn, newLedger, openTurn, payOwedOf, readOutput };
