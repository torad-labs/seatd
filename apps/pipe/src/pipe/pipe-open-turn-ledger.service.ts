import {
  type InputKey,
  type RequestAnswer,
  resultOwnerOfFrame,
  type SeatFrame,
  type SeatLine,
  seatLineOf,
} from "./pipe-open-turn.policy.ts";
import {
  type Ledger,
  readMessageState,
  readSessionState,
  settleRead,
  takeEcho,
  takeInput,
} from "./pipe-open-turn-inputs.service.ts";
import {
  anonymousEchoOfFrame,
  ownUserUuidOf,
  replayedEchoOfFrame,
  shownEchoOfFrame,
} from "./pipe-replayed-echo.policy.ts";

/**
 * Reads lines for one program under a Desktop pipe seat (`pipe-open-turn.service.ts`) into what it has open with
 * Desktop: owed lines, unanswered requests, the program's requests, and an open turn. A turn is open while it runs
 * or holds an untaken message; a withdrawn message keeps nothing open. `pipe-open-turn-close.service.ts` closes
 * what a stopped program left open.
 */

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

/**
 * Whether the user frame shows again an echo this launch has seen: history, not a message taken now. An echo seen for
 * the first time is remembered.
 */
function isShownAgain(echoes: Set<string>, frame: SeatFrame): boolean {
  const echo = replayedEchoOfFrame(frame);
  if (echo === undefined) {
    return false;
  }
  const isKnown = echoes.has(echo);
  echoes.add(echo);
  return isKnown;
}

/**
 * A line of a turn. A user frame that pays for no message held here, at a point where only it would open a turn, is
 * history when the launch saw that echo before; any other line of a turn is work. Echoes are remembered for the
 * launch either way, each by the identity its decoded frame gives (`pipe-replayed-echo.policy.ts`).
 */
function noteTurnLine(
  ledger: Ledger,
  frame: SeatFrame,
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
    ledger.isOnlyReplayed = isShownAgain(echoes, frame);
    return;
  }
  const shown = shownEchoOfFrame(frame, echoed);
  if (shown !== undefined) {
    echoes.add(shown);
  }
}

function readTurnLine(
  ledger: Ledger,
  frame: SeatFrame,
  read: { isUser: boolean; echoes: Set<string> },
): void {
  const { isUser, echoes } = read;
  let echoed: InputKey | undefined;
  let uuid: string | undefined;
  if (isUser && ledger.pending.size > 0) {
    uuid = ownUserUuidOf(frame);
    if (uuid !== undefined && ledger.taken.has(uuid)) {
      return;
    }
    if (uuid !== undefined && ledger.pending.has(uuid)) {
      echoed = uuid;
    } else {
      echoed = anonymousEchoOfFrame(frame, ledger.pending);
    }
    if (uuid !== undefined && echoed !== undefined) {
      ledger.taken.add(uuid);
    }
  }
  noteTurnLine(ledger, frame, { isUser, echoed, echoes });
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
function readResult(ledger: Ledger, frame: SeatFrame): void {
  const owner = resultOwnerOfFrame(frame);
  if (owner === undefined) {
    let key = ledger.first;
    if (!(ledger.isTurnStarted || ledger.isIdleSaid)) {
      key = ledger.pending.values().next().value;
    }
    if (key !== undefined) {
      takeInput(ledger, key);
    }
  } else {
    if (owner !== null) {
      ledger.pending.delete(owner);
      ledger.held.delete(owner);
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
    settleRead(ledger);
    return "withdrawn";
  }
  if (asked?.subtype === "get_context_usage") {
    return "context";
  }
  return undefined;
}

/** Reads one decoded frame of the program's output. `echoes` are the launch's: every echo seen, whichever program showed it. */
function readOutput(
  ledger: Ledger,
  frame: SeatFrame,
  read: SeatLine,
  echoes: Set<string>,
): TurnUsage["kind"] | undefined {
  if (read.kind === "sessionState") {
    readSessionState(ledger, read.state);
    return undefined;
  }
  if (read.kind === "message") {
    readMessageState(ledger, read);
    return undefined;
  }
  if (read.kind === "turn") {
    readTurnLine(ledger, frame, { isUser: read.isUser === true, echoes });
    return "turn";
  }
  if (read.kind === "result") {
    readResult(ledger, frame);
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

export type { TurnUsage };
export { forgetReplayedTurn, readOutput, rememberOnSuccess };
