import {
  anonymousEchoOf,
  type DesktopRequest,
  type InputKey,
  isReplayedEcho,
  type RequestAnswer,
  resultOwnerOf,
  type SeatLine,
  seatLineOf,
  uuidOfUserLine,
} from "./pipe-open-turn.policy.ts";

/**
 * Reads lines for one program under a Desktop pipe seat (`pipe-open-turn.service.ts`) into what it has open with
 * Desktop: owed lines, unanswered requests, the program's requests, and an open turn. A turn is open while it runs
 * or holds an untaken message; a withdrawn message keeps nothing open. `pipe-open-turn-close.service.ts` closes
 * what a stopped program left open.
 */

/** What one program under the seat has open with Desktop. */
interface Ledger {
  isTurnStarted: boolean;
  /** Whether `system/session_state_changed` last reported the program running (`running`/`requires_action`). */
  isRunningSaid: boolean;
  /** Whether the open turn has only replayed echoes of no message held here to show for itself: maybe history. */
  isOnlyReplayed: boolean;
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
    isOnlyReplayed: false,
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
  ledger.isOnlyReplayed = false;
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

/** A replayed echo that pays for no message held here may be history; any other line of a turn is work. */
function noteWork(
  ledger: Ledger,
  line: string,
  read: { isUser: boolean; echoed: InputKey | undefined },
): void {
  const isReplayed = read.isUser && read.echoed === undefined && isReplayedEcho(line);
  ledger.isOnlyReplayed = isReplayed && (ledger.isOnlyReplayed || !ledger.isTurnStarted);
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
  noteWork(ledger, line, { isUser, echoed });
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
  ledger.isOnlyReplayed = false;
  if (ledger.pending.size === 0) {
    ledger.taken.clear();
  }
}

/**
 * A result the program wrote before came by again. It ends no turn, but a turn only replayed echoes opened is the
 * history that result ended long ago, and is taken back: nothing runs, and stopping the program owes Desktop nothing.
 */
function forgetReplayedTurn(ledger: Ledger): void {
  if (ledger.isOnlyReplayed) {
    ledger.isTurnStarted = false;
    ledger.isOnlyReplayed = false;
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

export type { Ledger, TurnUsage };
export {
  endTurn,
  forgetReplayedTurn,
  hasQueuedInput,
  isLedgerOpen,
  isLedgerStarted,
  newLedger,
  openTurn,
  readOutput,
  rememberOnSuccess,
};
