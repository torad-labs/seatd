import type { DesktopRequest, InputKey } from "./pipe-open-turn.policy.ts";

/*
 * What a program under a Desktop pipe seat was given and has not finished (`pipe-open-turn-ledger.service.ts`): how a
 * message enters, how it leaves, and what the program's own word that it is idle settles.
 */

/** What one program under the seat has open with Desktop. */
interface Ledger {
  isTurnStarted: boolean;
  /** Whether `system/session_state_changed` last reported the program running (`running`/`requires_action`). */
  isRunningSaid: boolean;
  /** Whether it last reported the program idle: it runs no turn. A bridge says so between two queued messages too. */
  isIdleSaid: boolean;
  /** Whether it says of each message where it stands. Only then does its silence about one mean anything. */
  isMessageSaid: boolean;
  /** The messages it says it has, queued or running, whether Desktop sent them or not. */
  readonly held: Set<string>;
  /** Messages it is known to have read. One it does not hold, once it is idle, is over, whatever it echoed. */
  readonly read: Set<InputKey>;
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

function newLedger(): Ledger {
  return {
    isTurnStarted: false,
    isRunningSaid: false,
    isIdleSaid: false,
    isMessageSaid: false,
    held: new Set(),
    read: new Set(),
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
  ledger.held.clear();
  ledger.read.clear();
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
  ledger.read.delete(key);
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

/** Once an idle program holds no message either, every one it has read is over. */
function settleRead(ledger: Ledger): void {
  if (!ledger.isIdleSaid || ledger.held.size > 0) {
    return;
  }
  for (const key of [...ledger.read]) {
    takeInput(ledger, key);
  }
}

/** The program says where a message it was given stands: still with it, or over. */
function readMessageState(
  ledger: Ledger,
  message: { readonly uuid: string; readonly isOver: boolean },
): void {
  ledger.isMessageSaid = true;
  if (message.isOver) {
    ledger.held.delete(message.uuid);
    takeInput(ledger, message.uuid);
    settleRead(ledger);
  } else {
    ledger.held.add(message.uuid);
  }
}

/**
 * The program answered something written after these messages, so it has read them, and one it holds it has said so of
 * by now. A program that never says so tells nothing by its silence.
 */
function noteRead(ledger: Ledger, keys: Iterable<InputKey>): void {
  if (!ledger.isMessageSaid) {
    return;
  }
  for (const key of keys) {
    if (ledger.pending.has(key)) {
      ledger.read.add(key);
    }
  }
  settleRead(ledger);
}

function readSessionState(ledger: Ledger, state: "running" | "idle"): void {
  ledger.isRunningSaid = state === "running";
  ledger.isIdleSaid = state === "idle";
  // A program that says it runs is at work: its turn is no history.
  ledger.isOnlyReplayed = ledger.isOnlyReplayed && !ledger.isRunningSaid;
  if (ledger.isIdleSaid) {
    ledger.isTurnStarted = false;
    ledger.isOnlyReplayed = false;
    ledger.first = undefined;
    settleRead(ledger);
  }
}

export type { Ledger };
export {
  endTurn,
  hasQueuedInput,
  isLedgerOpen,
  isLedgerStarted,
  newLedger,
  noteRead,
  openTurn,
  readMessageState,
  readSessionState,
  takeEcho,
  takeInput,
};
