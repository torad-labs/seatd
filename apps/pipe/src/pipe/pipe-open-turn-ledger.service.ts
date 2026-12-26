import { isAskedAgain, settingKeysOf } from "./pipe-control-replay.policy.ts";
import {
  type DesktopRequest,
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

/** Desktop's request `line` goes to the program, which owes it an answer. The same line sent again is one request. */
function noteAsked(ledger: Ledger, line: string): void {
  const read = seatLineOf(line);
  if (read.kind === "request") {
    const open = ledger.desktopAsked.get(read.requestId);
    const isIdShared = open !== undefined && (open.isIdShared === true || open.line !== line);
    ledger.desktopAsked.set(read.requestId, { ...read, line, isIdShared });
  }
}

/**
 * Tells `answer` what the program makes of `line`, beside whoever asked to be told of it before.
 * First-line controls pass through without interception; register their receipts here too.
 */
function rememberOnSuccess(ledger: Ledger, line: string, answer: RequestAnswer): void {
  const read = seatLineOf(line);
  if (read.kind !== "request") {
    return;
  }
  const open = ledger.desktopAsked.get(read.requestId);
  if (open?.isIdShared === true) {
    return;
  }
  ledger.desktopAsked.set(read.requestId, {
    ...read,
    line,
    onAccepted: (folder?: string): void => {
      open?.onAccepted?.(folder);
      answer.accept(folder);
    },
    onRefused: (): void => {
      open?.onRefused?.();
      answer.refuse?.();
    },
    onAskedAgain: (): void => {
      open?.onAskedAgain?.();
      answer.askedAgain?.();
    },
  });
}

/** The program took `taken`: what was asked before it to set the same thing, and is still open, is an older word. */
function overtakeEarlier(ledger: Ledger, taken: DesktopRequest): void {
  const keys = settingKeysOf(taken.line ?? "");
  if (keys.length === 0) {
    return;
  }
  for (const [requestId, open] of ledger.desktopAsked) {
    if (open === taken) {
      return;
    }
    if (settingKeysOf(open.line ?? "").some((key) => keys.includes(key))) {
      ledger.desktopAsked.set(requestId, { ...open, isOvertaken: true });
    }
  }
}

/**
 * The line to ask the next program when this one stops without answering `request`. None for a request the next one
 * cannot answer as well, one whose id another shared, since no answer could be told to be its own, and one a later
 * request overtook.
 */
function lineAskedAgain({ line, isIdShared, isOvertaken }: DesktopRequest): string | undefined {
  if (line === undefined || isIdShared === true || isOvertaken === true || !isAskedAgain(line)) {
    return undefined;
  }
  return line;
}

function owesAskedAgain(ledger: Ledger): boolean {
  return [...ledger.desktopAsked.values()].some((request) => lineAskedAgain(request) !== undefined);
}

/** Moves what the next program is asked again from `left` to `next`, and answers its lines in the order asked. */
function moveAskedAgain(left: Ledger, next: Ledger): readonly string[] {
  const lines: string[] = [];
  for (const [requestId, request] of left.desktopAsked) {
    const line = lineAskedAgain(request);
    if (line !== undefined) {
      left.desktopAsked.delete(requestId);
      next.desktopAsked.set(requestId, request);
      request.onAskedAgain?.();
      lines.push(line);
    }
  }
  return lines;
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

/** The program's answer to Desktop. True when it gave back a message, which then keeps no turn open. */
function readResponse(ledger: Ledger, read: Extract<SeatLine, { readonly kind: "response" }>): boolean {
  const asked = ledger.desktopAsked.get(read.requestId);
  if (asked !== undefined && read.isSuccess === true) {
    overtakeEarlier(ledger, asked);
  }
  ledger.desktopAsked.delete(read.requestId);
  if (read.isSuccess === true) {
    asked?.onAccepted?.(read.folder);
  } else if (read.isSuccess === false) {
    asked?.onRefused?.();
  }
  const target = asked?.withdraws;
  const isWithdrawn = read.isCancelled === true && target !== undefined && ledger.pending.has(target);
  if (isWithdrawn && (read.withdrawn ?? target) === target) {
    takeInput(ledger, target);
    settleRead(ledger);
    return true;
  }
  return false;
}

/** Reads one decoded frame of the program's output, and says whether it bears on an open turn. `echoes` are the launch's: every echo seen, whichever program showed it. */
function readOutput(ledger: Ledger, frame: SeatFrame, read: SeatLine, echoes: Set<string>): boolean {
  if (read.kind === "sessionState") {
    readSessionState(ledger, read.state);
    return false;
  }
  if (read.kind === "message") {
    readMessageState(ledger, read);
    return false;
  }
  if (read.kind === "turn") {
    readTurnLine(ledger, frame, { isUser: read.isUser === true, echoes });
    return true;
  }
  if (read.kind === "result") {
    readResult(ledger, frame);
    return true;
  }
  if (read.kind === "request") {
    ledger.programAsked.add(read.requestId);
    ledger.isOnlyReplayed = false;
  } else if (read.kind === "response") {
    return readResponse(ledger, read);
  } else if (read.kind === "cancel") {
    ledger.programAsked.delete(read.requestId);
  }
  return false;
}

export { forgetReplayedTurn, moveAskedAgain, noteAsked, owesAskedAgain, readOutput, rememberOnSuccess };
