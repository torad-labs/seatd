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
import { replayedEchoOf } from "./pipe-replayed-echo.policy.ts";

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
  /** Whether the open turn has only echoes the launch had seen before to show for itself: maybe history. */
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

/**
 * Whether the user line shows again an echo this launch has seen: history, not a message taken now. An echo seen for
 * the first time is remembered.
 */
function isShownAgain(echoes: Set<string>, line: string): boolean {
  const echo = replayedEchoOf(line);
  if (echo === undefined) {
    return false;
  }
  const isKnown = echoes.has(echo);
  echoes.add(echo);
  return isKnown;
}

/**
 * A line of a turn. A user line that pays for no message held here, at a point where only it would open a turn, is
 * history when the launch saw that echo before; any other line of a turn is work. Echoes are remembered for the
 * launch either way, each by the identity its whole line gives (`pipe-replayed-echo.policy.ts`); a line that pays for
 * a message Desktop named and gives no identity of its own, by that name.
 */
function noteTurnLine(
  ledger: Ledger,
  line: string,
  read: {
    readonly isUser: boolean;
    readonly echoed: InputKey | undefined;
    readonly echoes: Set<string>;
  },
): void {
  const { echoed, echoes } = read;
  const couldOpen = ledger.isOnlyReplayed || !ledger.isTurnStarted;
  ledger.isOnlyReplayed = false;
  if (!read.isUser) {
    return;
  }
  if (echoed === undefined && couldOpen) {
    ledger.isOnlyReplayed = isShownAgain(echoes, line);
    return;
  }
  // An echo is known by the identity its whole line gives; a line that gives none, by the name Desktop paid under.
  let shown = replayedEchoOf(line);
  if (typeof echoed === "string") {
    shown ??= echoed;
  }
  if (shown !== undefined) {
    echoes.add(shown);
  }
}

function readTurnLine(ledger: Ledger, line: string, read: { isUser: boolean; echoes: Set<string> }): void {
  const { isUser, echoes } = read;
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
  noteTurnLine(ledger, line, { isUser, echoed, echoes });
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
 * A result the program wrote before came by again. It ends no turn, but a turn opened only by echoes the launch had
 * already seen is the history that result ended long ago, and is taken back: nothing runs, and stopping the program
 * owes Desktop nothing. Says whether a turn was taken back.
 */
function forgetReplayedTurn(ledger: Ledger): boolean {
  if (!ledger.isOnlyReplayed) {
    return false;
  }
  ledger.isTurnStarted = false;
  ledger.isOnlyReplayed = false;
  return true;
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

/** Reads one line of the program's output. `echoes` are the launch's: every echo seen, whichever program showed it. */
function readOutput(
  ledger: Ledger,
  line: string,
  read: SeatLine,
  echoes: Set<string>,
): TurnUsage["kind"] | undefined {
  if (read.kind === "sessionState") {
    ledger.isRunningSaid = read.state === "running";
    // A program that says it runs is at work: its turn is no history.
    ledger.isOnlyReplayed = ledger.isOnlyReplayed && !ledger.isRunningSaid;
    return undefined;
  }
  if (read.kind === "turn") {
    readTurnLine(ledger, line, { isUser: read.isUser === true, echoes });
    return "turn";
  }
  if (read.kind === "result") {
    readResult(ledger, line);
    return "result";
  }
  if (read.kind === "request") {
    ledger.programAsked.add(read.requestId);
    ledger.isOnlyReplayed = false;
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
