import { ENTER, limits, PASTE_END, PASTE_START } from "./_submit-world.ts";
import type {
  AfterErase,
  EntryView,
  TurnEnterRequest,
  TurnEntryEffect,
  TurnEntryInput,
  TurnEntryMachineOutcome,
  TurnEntryState,
  TurnEraseRequest,
} from "./turn-entry.types.ts";

/* The states, events and effects the turn-entry machine's table test reads its rows in. */

export interface Row {
  readonly name: string;
  readonly from: TurnEntryState;
  readonly event: TurnEntryInput;
  readonly to: TurnEntryState;
  readonly effects?: readonly TurnEntryEffect[];
}

export const WAIT_MS = 2000;
export const POLL_MS = 5;
export const SETTLE_MS = 150;
export const DEL = "\u007f";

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
export const afterNotSeen: AfterErase = { kind: "notSeen", piece: 2 };
export const afterNone: AfterErase = { kind: "none" };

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
export const entering = (of = request): TurnEntryState => ({ kind: "entering", request: of });
export const awaitingCleared = (of = request): TurnEntryState => ({
  kind: "awaitingCleared",
  request: of,
});
export const erasing = (after: AfterErase): TurnEntryState => ({
  kind: "erasing",
  limits,
  after,
});
export const awaitingErased = (after: AfterErase): TurnEntryState => ({
  kind: "awaitingErased",
  limits,
  after,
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
