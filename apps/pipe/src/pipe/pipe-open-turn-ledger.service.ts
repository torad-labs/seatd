import type { DesktopRecord, DesktopTurnFrames } from "./pipe-desktop.port.ts";
import {
  anonymousEchoOf,
  type DesktopRequest,
  type InputKey,
  type RequestAnswer,
  resultOwnerOf,
  type SeatLine,
  seatLineOf,
  uuidOfUserLine,
} from "./pipe-open-turn.policy.ts";
import { type ClosingWords, unstartedWords } from "./pipe-open-turn-words.policy.ts";
import type { StdoutRelay } from "./pipe-stdout-relay.service.ts";

/**
 * Reads lines for one program under a Desktop pipe seat (`pipe-open-turn.service.ts`) and closes what it left open
 * when stopped: owed lines, unanswered requests, the program's requests, and an open turn. A turn is open while it
 * runs or holds an untaken message; a withdrawn message keeps nothing open.
 */

const INTERRUPT_SUBTYPE = "interrupt";

/** What one program under the seat has open with Desktop. */
interface Ledger {
  isTurnStarted: boolean;
  /** Whether `system/session_state_changed` last reported the program running (`running`/`requires_action`). */
  isRunningSaid: boolean;
  readonly pending: Set<InputKey>;
  /** Repeated echoes of the same generated UUID cannot pay for two identical anonymous inputs. */
  readonly taken: Set<string>;
  readonly pendingReceipts: Set<() => void>;
  /** The current turn's admission, retained after its echo so an interrupted turn can still be identified. */
  first: InputKey | undefined;
  readonly desktopAsked: Map<string, DesktopRequest>;
  readonly programAsked: Set<string>;
  readonly owed: string[];
}

/** First-line controls pass through without interception; register their receipts here too. */
function rememberOnSuccess(ledger: Ledger, line: string, answer: RequestAnswer): void {
  const read = seatLineOf(line);
  if (read.kind === "request") {
    ledger.desktopAsked.set(read.requestId, {
      ...read,
      onAccepted: (): void => answer.accept(),
      onRefused: (): void => answer.refuse?.(),
    });
  }
}

function newLedger(): Ledger {
  return {
    isTurnStarted: false,
    isRunningSaid: false,
    pending: new Set(),
    taken: new Set(),
    pendingReceipts: new Set(),
    first: undefined,
    desktopAsked: new Map(),
    programAsked: new Set(),
    owed: [],
  };
}

/** Whether the program runs a turn, or holds a message it has not taken. */
function isLedgerOpen(ledger: Ledger): boolean {
  return ledger.isTurnStarted || ledger.pending.size > 0;
}

/** Whether a turn has begun (by a turn line or `session_state_changed: running`/`requires_action`). */
function isLedgerStarted(ledger: Ledger): boolean {
  return ledger.isTurnStarted || ledger.isRunningSaid;
}

/** Would stopping this turn discard an admission behind it, including one still waiting after the previous result? */
function hasQueuedInput(ledger: Ledger): boolean {
  if (ledger.first !== undefined && ledger.pending.has(ledger.first)) {
    return ledger.pending.size > 1;
  }
  return ledger.pending.size > 0;
}

/** Forgets every turn and message, as when the program is gone. */
function endTurn(ledger: Ledger): void {
  ledger.isTurnStarted = false;
  ledger.isRunningSaid = false;
  ledger.pending.clear();
  for (const remove of ledger.pendingReceipts) {
    remove();
  }
  ledger.pendingReceipts.clear();
  ledger.taken.clear();
  ledger.first = undefined;
}

function openTurn(ledger: Ledger, key: InputKey): void {
  if (!isLedgerOpen(ledger)) {
    ledger.first = key;
  }
  ledger.pending.add(key);
}

function takeInput(ledger: Ledger, key: InputKey): void {
  ledger.pending.delete(key);
  if (ledger.first === key) {
    ledger.first = undefined;
  }
}

function takeEcho(ledger: Ledger, key: InputKey, uuid: string | undefined): void {
  if (ledger.first === undefined || ledger.pending.has(ledger.first)) {
    ledger.first = uuid ?? key;
  }
  ledger.pending.delete(key);
}

function readTurnLine(ledger: Ledger, line: string, isUser: boolean): void {
  let echoed: InputKey | undefined;
  let uuid: string | undefined;
  if (isUser && ledger.pending.size > 0) {
    uuid = uuidOfUserLine(line);
    if (uuid !== undefined && ledger.taken.has(uuid)) {
      return;
    }
    if (uuid !== undefined && ledger.pending.has(uuid)) {
      echoed = uuid;
    } else {
      echoed = anonymousEchoOf(line, ledger.pending);
    }
    if (uuid !== undefined && echoed !== undefined) {
      ledger.taken.add(uuid);
    }
  }
  if (!ledger.isTurnStarted) {
    ledger.isTurnStarted = true;
    ledger.first = echoed;
    if (!isUser) {
      ledger.first = ledger.pending.values().next().value;
    }
  }
  if (echoed !== undefined) {
    takeEcho(ledger, echoed, uuid);
  }
}

/** A source-attributed result pays only its own input; legacy results rely on observed order. */
function readResult(ledger: Ledger, line: string): void {
  const owner = resultOwnerOf(line);
  if (owner === undefined) {
    let key = ledger.first;
    if (!ledger.isTurnStarted) {
      key = ledger.pending.values().next().value;
    }
    if (key !== undefined) {
      takeInput(ledger, key);
    }
  } else {
    if (owner !== null) {
      ledger.pending.delete(owner);
    }
    if (ledger.first !== undefined && ledger.first !== owner && !ledger.pending.has(ledger.first)) {
      return;
    }
  }
  ledger.first = undefined;
  ledger.isTurnStarted = false;
  if (ledger.pending.size === 0) {
    ledger.taken.clear();
  }
}

interface TurnUsage {
  readonly kind: "result" | "context" | "turn" | "withdrawn";
  readonly isOpen: boolean;
}

function readResponse(
  ledger: Ledger,
  read: Extract<SeatLine, { readonly kind: "response" }>,
): TurnUsage["kind"] | undefined {
  const asked = ledger.desktopAsked.get(read.requestId);
  ledger.desktopAsked.delete(read.requestId);
  if (read.isSuccess === true) {
    asked?.onAccepted?.();
  } else if (read.isSuccess === false) {
    asked?.onRefused?.();
  }
  const target = asked?.withdraws;
  const isWithdrawn = read.isCancelled === true && target !== undefined && ledger.pending.has(target);
  if (isWithdrawn && (read.withdrawn ?? target) === target) {
    takeInput(ledger, target);
    return "withdrawn";
  }
  if (asked?.subtype === "get_context_usage") {
    return "context";
  }
  return undefined;
}

function readOutput(ledger: Ledger, line: string, read: SeatLine): TurnUsage["kind"] | undefined {
  if (read.kind === "sessionState") {
    ledger.isRunningSaid = read.state === "running";
    return undefined;
  }
  if (read.kind === "turn") {
    readTurnLine(ledger, line, read.isUser === true);
    return "turn";
  }
  if (read.kind === "result") {
    readResult(ledger, line);
    return "result";
  }
  if (read.kind === "request") {
    ledger.programAsked.add(read.requestId);
  } else if (read.kind === "response") {
    return readResponse(ledger, read);
  } else if (read.kind === "cancel") {
    ledger.programAsked.delete(read.requestId);
  }
  return undefined;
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

function settleControls(stdout: StdoutRelay, ledger: Ledger, frames: DesktopTurnFrames, error: string): void {
  for (const { requestId, subtype } of ledger.desktopAsked.values()) {
    stdout.insertLine(JSON.stringify(answerOf(frames, { requestId, subtype, error })));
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

export type { Ledger, TurnUsage };
export {
  closeOut,
  emitFailedSwitchError,
  endTurn,
  hasQueuedInput,
  isLedgerOpen,
  isLedgerStarted,
  newLedger,
  openTurn,
  payOwedOf,
  readOutput,
  refuseRequest,
  rememberOnSuccess,
  settleControls,
};
