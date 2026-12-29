import type { Clock } from "#kernel/clock.port.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import {
  type InputWatchDeps,
  observeInput,
  sendKeys,
  startWaiting,
  type Waiting,
} from "./input-watch.service.ts";
import type { SeatKeyboard } from "./seat-keyboard.port.ts";
import type { ScreenHash, SubmitLimits } from "./submit.types.ts";
import { transitionTurnEntry } from "./turn-entry.machine.ts";
import type {
  TurnEnterRequest,
  TurnEntryEffect,
  TurnEntryInput,
  TurnEntryMachineOutcome,
  TurnEntryRequest,
  TurnEntryState,
} from "./turn-entry.types.ts";
import { splitTurnText, type TurnPieceRule } from "./turn-pieces.policy.ts";
import type { TurnScreen } from "./turn-screen.port.ts";

/** `onTyping` runs right before the first key of the attempt goes to the seat, `onEnter` right before the one Enter. */
interface TurnEntryHooks {
  onTyping(): void;
  onEnter(): void;
}

/** What one step's effects came to: the input they produced at once, the wait now open, or the end. */
interface EffectsRun {
  readonly next: TurnEntryInput | undefined;
  readonly waiting: Waiting | undefined;
  readonly settleMs: number | undefined;
  readonly concluded: TurnEntryMachineOutcome | undefined;
}

function settleFor(clock: Clock, ms: number): Promise<TurnEntryInput> {
  return new Promise((resolve) => {
    clock.setTimer(ms, () => resolve({ kind: "settled" }));
  });
}

function hashAtEnd(deps: TurnEntryServiceDeps, seat: SeatName): ScreenHash | undefined {
  const hash = deps.screen.readHash(seat);
  if (hash.ok) {
    return hash.value;
  }
  return undefined;
}

/** Carries out one step's effects in order. */
function runEffects(
  deps: InputWatchDeps,
  options: { readonly seat: SeatName; readonly hooks: TurnEntryHooks; readonly waiting: Waiting | undefined },
  effects: readonly TurnEntryEffect[],
): EffectsRun {
  let { waiting } = options;
  let next: TurnEntryInput | undefined;
  let settleMs: number | undefined;
  for (const effect of effects) {
    switch (effect.kind) {
      case "typingStarts":
        options.hooks.onTyping();
        break;
      case "enterStarts":
        options.hooks.onEnter();
        break;
      case "sendKeys":
        waiting = undefined;
        next = sendKeys(deps, { seat: options.seat, keys: effect.keys });
        break;
      case "awaitInput":
        waiting = startWaiting(deps, effect);
        break;
      case "settle":
        waiting = undefined;
        settleMs = effect.ms;
        break;
      case "finish":
        return { next, waiting, settleMs, concluded: effect.outcome };
      case "rejected":
        throw new Error(`turn-entry machine rejected ${effect.event} in ${effect.state}`);
      default: {
        const unreachable: never = effect;
        throw new Error(`unreachable turn-entry effect ${JSON.stringify(unreachable)}`);
      }
    }
  }
  return { next, waiting, settleMs, concluded: undefined };
}

async function nextInputOf(
  deps: InputWatchDeps,
  options: { readonly seat: SeatName; readonly state: TurnEntryState },
  run: EffectsRun,
): Promise<TurnEntryInput> {
  if (run.next !== undefined) {
    return run.next;
  }
  if (run.settleMs !== undefined) {
    return await settleFor(deps.clock, run.settleMs);
  }
  if (run.waiting === undefined) {
    throw new Error(`turn-entry machine stopped in ${options.state.kind} with nothing to wait for`);
  }
  return await observeInput(deps, { seat: options.seat, waiting: run.waiting });
}

async function runEntry(
  deps: TurnEntryServiceDeps,
  seat: SeatName,
  options: { readonly request: TurnEntryRequest; readonly hooks: TurnEntryHooks },
): Promise<TurnEntryMachineOutcome> {
  let state: TurnEntryState = { kind: "idle" };
  let input: TurnEntryInput = { kind: "requested", request: options.request };
  let waiting: Waiting | undefined;
  for (;;) {
    const { state: nextState, effects } = transitionTurnEntry(state, input);
    state = nextState;
    const run = runEffects(deps, { seat, hooks: options.hooks, waiting }, effects);
    if (run.concluded !== undefined) {
      return run.concluded;
    }
    ({ waiting } = run);
    input = await nextInputOf(deps, { seat, state }, run);
  }
}

async function enter(
  deps: TurnEntryServiceDeps,
  seat: SeatName,
  entry: TurnEntryText,
): Promise<TurnEntryOutcome> {
  let pieces: readonly string[] | undefined = [entry.text];
  let uncut: TurnEnterRequest["uncut"] = { echoPattern: entry.echoPattern };
  if (entry.fold !== undefined) {
    pieces = splitTurnText(entry.text, entry.fold);
    uncut = undefined;
  }
  if (pieces === undefined) {
    return { kind: "screenTooSmall", enterPresses: 0, screenHash: hashAtEnd(deps, seat), pieceCount: 0 };
  }
  const request: TurnEntryRequest = {
    kind: "enter",
    pieces,
    uncut,
    settleMs: entry.settleMs,
    limits: deps.limits,
    hiddenPrefix: entry.hiddenPrefix,
    resumeAt: entry.resumeAt,
  };
  const outcome = await runEntry(deps, seat, {
    request,
    hooks: { onTyping: entry.onTyping, onEnter: entry.onEnter },
  });
  const { kind } = outcome;
  if (kind === "erased" || kind === "notErased") {
    throw new Error(`turn-entry machine answered ${kind} to an enter request`);
  }
  return { ...outcome, kind, screenHash: hashAtEnd(deps, seat), pieceCount: pieces.length };
}

async function erase(deps: TurnEntryServiceDeps, seat: SeatName, text: string): Promise<TurnEraseOutcome> {
  const outcome = await runEntry(deps, seat, {
    request: { kind: "erase", text, limits: deps.limits },
    hooks: { onTyping: (): void => undefined, onEnter: (): void => undefined },
  });
  if (outcome.kind === "erased" || outcome.kind === "notErased") {
    return outcome.kind;
  }
  return "seatGone";
}

export interface TurnEntryServiceDeps extends InputWatchDeps {
  /** Types without taking the seat's input turn: the caller holds that turn around the whole entry. */
  readonly keyboard: SeatKeyboard;
  readonly screen: TurnScreen;
  readonly clock: Clock;
  /** The closed loop's numbers: each wait's length and poll, and the most Enter presses. */
  readonly limits: SubmitLimits;
}

/** One message to enter, with the fold rule it is cut by, already made effective for the screen's rows. */
export interface TurnEntryText {
  readonly text: string;
  /** Undefined for a program whose pastes are not cut: the text goes as one piece. */
  readonly fold: TurnPieceRule | undefined;
  /** The marker such a program may show in place of a long piece. */
  readonly echoPattern?: RegExp | undefined;
  readonly settleMs: number;
  /** Runs right before the first key of this attempt goes to the seat, a resumed attempt's too. */
  onTyping(): void;
  /** Runs once, right before the one Enter goes, after every piece was seen in the box. */
  onEnter(): void;
  /** The mode prefix the program takes off the text's start and does not show ("" for none). */
  readonly hiddenPrefix: string;
  /** How many pieces an earlier attempt typed that the box still holds, paused behind a dialog; 0 for none. */
  readonly resumeAt: number;
}

/**
 * How an entry ended: `entered` (the whole text was seen, Enter pressed and the box seen empty), `boxNotEmpty`
 * (the box held text, nothing typed), `screenTooSmall` (the text has a newline the screen is too short to paste
 * unfolded, nothing typed), `notSeen` (a piece never seen in the box), `notCleared` (Enter never emptied the
 * box), `boxChanged` (after Enter the box showed something other than the text or nothing, left alone),
 * `paused` (a dialog took focus or the box went undrawn: nothing more typed, the typed pieces left in the box),
 * `dialogAfterEnter` (a dialog opened on Enter: the message was not taken) and `seatGone`. For `notSeen` and `notCleared`, `isErased` says whether what was typed was erased; for `boxNotEmpty`
 * and `boxChanged`, `box` is the box's text. Each carries the Enter presses and the frame's hash at the end,
 * undefined once the seat is gone.
 */
export interface TurnEntryOutcome {
  readonly kind: Exclude<TurnEntryMachineOutcome["kind"], "erased" | "notErased"> | "screenTooSmall";
  readonly enterPresses: number;
  readonly screenHash: ScreenHash | undefined;
  /** How many pieces the text was cut into. */
  readonly pieceCount: number;
  /** The 1-based piece that was never seen in the box, for notSeen. */
  readonly unseenPiece?: number | undefined;
  readonly isErased?: boolean | undefined;
  readonly box?: string | undefined;
  /** For `paused`: why no more was typed (a dialog has focus, or no box is drawn) and how many pieces the box holds. */
  readonly pause?: "dialog" | "boxHidden" | undefined;
  readonly typedPieces?: number | undefined;
}

/** How an erase ended: the box read empty after it, still held text, or the seat was gone. */
export type TurnEraseOutcome = "erased" | "notErased" | "seatGone";

export interface TurnEntryService {
  /**
   * Enters one whole message into the seat's input box as the owner's own turn (06-state-machines.md section
   * 3a), for a caller that already holds the seat's input gate: taking it again would wait on itself.
   */
  enterInHeldTurn(seat: SeatName, entry: TurnEntryText): Promise<TurnEntryOutcome>;
  /** Erases `text` from the box, for a caller that already holds the seat's input gate. */
  eraseInHeldTurn(seat: SeatName, text: string): Promise<TurnEraseOutcome>;
}

/**
 * Runs the turn-entry machine against one seat the way the submit service runs the closed loop: the keys it asks
 * for go through the keyboard, and each wait reads the box at once, then on each frame change or poll tick, and
 * once more at the deadline.
 */
export function createTurnEntryService(deps: TurnEntryServiceDeps): TurnEntryService {
  return {
    enterInHeldTurn: (seat: SeatName, entry: TurnEntryText): Promise<TurnEntryOutcome> =>
      enter(deps, seat, entry),
    eraseInHeldTurn: (seat: SeatName, text: string): Promise<TurnEraseOutcome> => erase(deps, seat, text),
  };
}
