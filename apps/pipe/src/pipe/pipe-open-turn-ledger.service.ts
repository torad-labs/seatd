import type { DesktopRecord, DesktopTurnFrames } from "./pipe-desktop.port.ts";
import { seatLineOf, uuidOfUserLine } from "./pipe-open-turn.policy.ts";
import { type ClosingWords, unstartedWords } from "./pipe-open-turn-words.policy.ts";
import type { StdoutRelay } from "./pipe-stdout-relay.service.ts";

/*
 * What one program under a Desktop pipe seat has open with Desktop (`pipe-open-turn.service.ts`), read from its lines
 * in both directions, and how the launcher closes it when the program is stopped: what the program owes Desktop first,
 * then Desktop's unanswered requests, the program's own requests, and an open turn. A turn is open while the program
 * runs one and while it holds a message it has not taken: one sent while it was idle, until its turn starts, and one
 * sent while a turn ran, until the program echoes it under its uuid, taken into that turn or starting its own after
 * the `result`. A message the program holds that is withdrawn owes no `result`, so it keeps nothing open. A message
 * with no uuid sent while a turn runs cannot be told from the others when it is taken, so it is not waited for.
 */

const INTERRUPT_SUBTYPE = "interrupt";

/** What one program under the seat has open with Desktop. */
interface Ledger {
  /** Whether the program wrote a line of a turn since its last `result`, so it runs one that a `result` ends. */
  isTurnStarted: boolean;
  /** The user messages that open the next turn, by uuid ("" for one without): sent while none ran, or held at a result. */
  readonly unstarted: Set<string>;
  /** The user messages sent while a turn runs that the program has not yet taken, by uuid. */
  readonly queued: Set<string>;
  /** Desktop's requests to the program, by id, with each one's subtype. */
  readonly desktopAsked: Map<string, string>;
  /** The program's requests to Desktop, by id. */
  readonly programAsked: Set<string>;
  /** Lines Desktop is owed for what this program was started to finish, written once, by whoever comes first. */
  readonly owed: string[];
}

function newLedger(): Ledger {
  return {
    isTurnStarted: false,
    unstarted: new Set(),
    queued: new Set(),
    desktopAsked: new Map(),
    programAsked: new Set(),
    owed: [],
  };
}

/** Whether the program runs a turn, or holds a message it has not taken. */
function isLedgerOpen(ledger: Ledger): boolean {
  return ledger.isTurnStarted || ledger.unstarted.size > 0 || ledger.queued.size > 0;
}

/** Forgets every turn and message, as when the program is gone. */
function endTurn(ledger: Ledger): void {
  ledger.isTurnStarted = false;
  ledger.unstarted.clear();
  ledger.queued.clear();
}

/** A user message went to the program: it opens the next turn, or waits behind the running one. */
function openTurn(ledger: Ledger, uuid: string | undefined): void {
  if (!ledger.isTurnStarted) {
    ledger.unstarted.add(uuid ?? "");
  } else if (uuid !== undefined) {
    ledger.queued.add(uuid);
  }
}

/** A message withdrawn before the program took it owes no `result`, so it keeps nothing open. */
function withdraw(ledger: Ledger, uuid: string): void {
  ledger.unstarted.delete(uuid);
  ledger.queued.delete(uuid);
}

/**
 * A line of a turn: the first after a `result` starts one. When it echoes a message of those waiting, that one
 * started it and the rest wait for theirs; otherwise which started is not said, and the rest are taken as its.
 */
function readTurnLine(ledger: Ledger, line: string, isUser: boolean): void {
  let echoed: string | undefined;
  if (isUser && ledger.unstarted.size + ledger.queued.size > 0) {
    echoed = uuidOfUserLine(line);
  }
  if (!ledger.isTurnStarted) {
    ledger.isTurnStarted = true;
    if (echoed !== undefined && ledger.unstarted.delete(echoed)) {
      for (const uuid of ledger.unstarted) {
        if (uuid !== "") {
          ledger.queued.add(uuid);
        }
      }
    }
    ledger.unstarted.clear();
  }
  if (echoed !== undefined) {
    ledger.queued.delete(echoed);
  }
}

/** A `result` ends the running turn; what the program holds untaken opens the next one. */
function readResult(ledger: Ledger): void {
  ledger.isTurnStarted = false;
  ledger.unstarted.clear();
  for (const uuid of ledger.queued) {
    ledger.unstarted.add(uuid);
  }
  ledger.queued.clear();
}

function readOutput(ledger: Ledger, line: string): void {
  const read = seatLineOf(line);
  if (read.kind === "turn") {
    readTurnLine(ledger, line, read.isUser === true);
  } else if (read.kind === "result") {
    readResult(ledger);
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
  if (!isLedgerOpen(ledger)) {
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
export { closeOut, emitFailedSwitchError, endTurn, isLedgerOpen, newLedger, openTurn, payOwedOf, readOutput };
