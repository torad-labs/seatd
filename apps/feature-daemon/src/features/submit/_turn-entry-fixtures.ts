import type { SubmitLimits } from "./submit.types.ts";
import { transitionTurnEntry } from "./turn-entry.machine.ts";
import type {
  EntryView,
  TurnEnterRequest,
  TurnEntryEffect,
  TurnEntryInput,
  TurnEntryMachineOutcome,
  TurnEntryState,
  TurnEraseRequest,
} from "./turn-entry.types.ts";

/* The states, events and effects the turn-entry machine's table test reads its rows in. */

type After =
  | { readonly kind: "notSeen"; readonly piece: number }
  | { readonly kind: "notCleared" }
  | { readonly kind: "none" };

export interface Row {
  readonly name: string;
  readonly from: TurnEntryState;
  readonly event: TurnEntryInput;
  readonly to: TurnEntryState;
  readonly effects?: readonly TurnEntryEffect[];
}

export const MAX_ATTEMPTS = 3;
export const WAIT_MS = 2000;
export const POLL_MS = 5;
export const SETTLE_MS = 150;
export const PASTE_START = "\u001b[200~";
export const PASTE_END = "\u001b[201~";
export const DEL = "\u007f";
export const ENTER = "\r";

export const limits: SubmitLimits = { maxAttempts: MAX_ATTEMPTS, waitMs: WAIT_MS, pollMs: POLL_MS };
export const request: TurnEnterRequest = {
  kind: "enter",
  pieces: ["one\ntwo\n", "three\nfour\n", "five"],
  settleMs: SETTLE_MS,
  limits,
  hiddenPrefix: "",
  resumeAt: 0,
};
export const spaced: TurnEnterRequest = { ...request, pieces: ["top\n\n", "\n\n", "\n\nbottom"] };
export const trailing: TurnEnterRequest = { ...request, pieces: ["end\n\n", "\n"] };
export const shell: TurnEnterRequest = { ...request, pieces: ["!ls -la"], hiddenPrefix: "!" };
export const resumed: TurnEnterRequest = { ...request, resumeAt: 1 };
/** Every piece was seen before a dialog took focus: only Enter is left. */
export const resumedAtEnter: TurnEnterRequest = { ...request, resumeAt: request.pieces.length };
export const eraseRequest: TurnEraseRequest = { kind: "erase", text: "held words", limits };
export const afterNotSeen: After = { kind: "notSeen", piece: 2 };
export const afterNotCleared: After = { kind: "notCleared" };
export const afterNone: After = { kind: "none" };

export const idle: TurnEntryState = { kind: "idle" };
export const readingBox = (of = request): TurnEntryState => ({ kind: "readingBox", request: of });
export const pasting = (
  piece: number,
  options: { of?: TurnEnterRequest; before?: string } = {},
): TurnEntryState => ({
  kind: "pasting",
  request: options.of ?? request,
  piece,
  before: options.before ?? "",
});
export const settling = (piece: number, of = request): TurnEntryState => ({
  kind: "settling",
  request: of,
  piece,
});
export const checking = (next: number, of = request): TurnEntryState => ({
  kind: "checking",
  request: of,
  next,
});
export const awaitingEcho = (
  piece: number,
  options: { of?: TurnEnterRequest; before?: string } = {},
): TurnEntryState => ({
  kind: "awaitingEcho",
  request: options.of ?? request,
  piece,
  before: options.before ?? "",
});
export const entering = (of = request): TurnEntryState => ({ kind: "entering", request: of, presses: 1 });
export const awaitingCleared = (of = request): TurnEntryState => ({
  kind: "awaitingCleared",
  request: of,
  presses: 1,
});
export const erasing = (after: After, presses = 0): TurnEntryState => ({
  kind: "erasing",
  limits,
  after,
  presses,
});
export const awaitingErased = (after: After, presses = 0): TurnEntryState => ({
  kind: "awaitingErased",
  limits,
  after,
  presses,
});

export function ended(outcome: TurnEntryMachineOutcome): TurnEntryState {
  if (outcome.kind === "entered" || outcome.kind === "erased") {
    return { kind: "entered", outcome };
  }
  return { kind: "failed", outcome };
}
/** A state that ended with `outcome`, which carries no Enter press unless it says so. */
export const endedWith = (
  outcome: Pick<TurnEntryMachineOutcome, "kind"> & Partial<TurnEntryMachineOutcome>,
): TurnEntryState => ended({ enterPresses: 0, ...outcome });
export const failed = (kind: TurnEntryMachineOutcome["kind"], enterPresses = 0): TurnEntryState =>
  ended({ kind, enterPresses });
export const entered = (enterPresses: number): TurnEntryState => ended({ kind: "entered", enterPresses });
export const pausedAt = (pause: "dialog" | "boxHidden", typedPieces: number): TurnEntryState =>
  endedWith({ kind: "paused", pause, typedPieces });

export const observed = (inputLine: string, view: EntryView = "clear"): TurnEntryInput => ({
  kind: "observed",
  inputLine,
  view,
});
export const deadline = (inputLine: string, view: EntryView = "clear"): TurnEntryInput => ({
  kind: "deadline",
  inputLine,
  view,
});
export const bytesSent: TurnEntryInput = { kind: "bytesSent" };
export const settled: TurnEntryInput = { kind: "settled" };

export const awaitBox: TurnEntryEffect = { kind: "awaitInput", timeoutMs: WAIT_MS, pollMs: POLL_MS };
export const lookNow: TurnEntryEffect = { kind: "awaitInput", timeoutMs: 0, pollMs: POLL_MS };
export const typingStarts: TurnEntryEffect = { kind: "typingStarts" };
export const enterStarts: TurnEntryEffect = { kind: "enterStarts" };
export const sendPiece = (piece: string): TurnEntryEffect => ({
  kind: "sendKeys",
  keys: `${PASTE_START}${piece}${PASTE_END}`,
});
export const pressEnter: TurnEntryEffect = { kind: "sendKeys", keys: ENTER };

export function finishOf(state: TurnEntryState): TurnEntryEffect[] {
  if (state.kind === "entered" || state.kind === "failed") {
    return [{ kind: "finish", outcome: state.outcome }];
  }
  return [];
}

/** Feeds the machine one event after another and returns the keys it sent along the way, in order. */
export function keysAlong(
  events: readonly TurnEntryInput[],
  of: TurnEnterRequest = request,
): { readonly keys: readonly string[]; readonly state: TurnEntryState } {
  let state: TurnEntryState = idle;
  const keys: string[] = [];
  for (const event of [{ kind: "requested", request: of } as const, ...events]) {
    const next = transitionTurnEntry(state, event);
    ({ state } = next);
    for (const effect of next.effects) {
      if (effect.kind === "sendKeys") {
        keys.push(effect.keys);
      }
    }
  }
  return { keys, state };
}
