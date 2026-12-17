import type { Clock } from "#kernel/clock.port.ts";
import { refusalEffect, type SeatInputRefused } from "#kernel/input-refusal.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatInputGate } from "#kernel/seat-input-gate.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { INPUT_UNAVAILABLE, isInputEmpty } from "./input-line.policy.ts";
import type { ScreenObserver } from "./screen-observer.port.ts";
import type { SeatKeyboard } from "./seat-keyboard.port.ts";
import { attemptOf, transitionSubmit } from "./submit.machine.ts";
import type {
  ScreenHash,
  SeatGone,
  SubmitEffect,
  SubmitInput,
  SubmitLimits,
  SubmitOutcome,
  SubmitState,
} from "./submit.types.ts";

type AwaitInput = Extract<SubmitEffect, { kind: "awaitInput" }>;

/** What the keyboard's answer to a send is as the machine reads it. */
type SentInput = Extract<SubmitInput, { kind: "bytesSent" | "seatGone" }>;

/** What a wait on the screen ends in. */
type ObservedInput = Extract<SubmitInput, { kind: "observed" | "deadline" | "seatGone" }>;

/** One wait the machine asked for: its deadline on the monotonic clock, and whether it has looked yet. */
interface Waiting {
  readonly deadlineMs: number;
  readonly pollMs: number;
  hasLooked: boolean;
}

/** What one step's effects came to: the wait now open, the input they produced at once, or the end of the loop. */
interface EffectsRun {
  readonly waiting: Waiting | undefined;
  readonly next: SubmitInput | undefined;
  readonly concluded: Result<SubmitReceipt, SubmitFailure> | undefined;
}

const encoder = new TextEncoder();

/** The keyboard's answer: the machine's input, or a refusal that ends the loop before the machine hears of it. */
function send(deps: SubmitServiceDeps, seat: SeatName, keys: string): SentInput | SeatInputRefused {
  const sent = deps.keyboard.sendBytes(seat, encoder.encode(keys));
  if (sent.ok) {
    return { kind: "bytesSent" };
  }
  if (sent.error.kind === "inputRefused") {
    return sent.error;
  }
  return { kind: "seatGone" };
}

/** Resolves when the frame changes or the next tick is due; false when the seat went away. */
async function nextTick(deps: SubmitServiceDeps, seat: SeatName, waiting: Waiting): Promise<boolean> {
  const { clock, screen } = deps;
  const remaining = waiting.deadlineMs - clock.monotonicMs();
  if (remaining <= 0) {
    return true;
  }
  const stop = new AbortController();
  const timer = clock.setTimer(Math.min(waiting.pollMs, remaining), () => stop.abort());
  const changed = await screen.waitForChange(seat, { signal: stop.signal });
  clock.clearTimer(timer);
  return changed.ok || changed.error.kind === "cancelled";
}

async function observe(deps: SubmitServiceDeps, seat: SeatName, waiting: Waiting): Promise<ObservedInput> {
  if (waiting.hasLooked && !(await nextTick(deps, seat, waiting))) {
    return { kind: "seatGone" };
  }
  waiting.hasLooked = true;
  const reading = deps.screen.readInputLine(seat);
  if (!reading.ok) {
    return { kind: "seatGone" };
  }
  if (deps.clock.monotonicMs() >= waiting.deadlineMs) {
    return { kind: "deadline", inputLine: reading.value };
  }
  return { kind: "observed", inputLine: reading.value };
}

function startWaiting(deps: SubmitServiceDeps, effect: AwaitInput): Waiting {
  return { deadlineMs: deps.clock.monotonicMs() + effect.timeoutMs, pollMs: effect.pollMs, hasLooked: false };
}

function conclude(
  deps: SubmitServiceDeps,
  seat: SeatName,
  outcome: SubmitOutcome,
): Result<SubmitReceipt, SubmitFailure> {
  switch (outcome.kind) {
    case "seatGone":
      return err({ kind: "seatGone", seat });
    case "pasteMarkerInText": {
      // The legacy looks the screen up before it checks the text (`server/Dispatch.kt:982-984`).
      const hash = deps.screen.readHash(seat);
      if (!hash.ok) {
        return err(hash.error);
      }
      return err({ kind: "pasteMarkerInText" });
    }
    default: {
      const hash = deps.screen.readHash(seat);
      if (!hash.ok) {
        return err(hash.error);
      }
      return ok({ outcome: { kind: outcome.kind, attempts: outcome.attempts }, screenHash: hash.value });
    }
  }
}

/** Carries out one step's effects in order, until one of them ends the loop. */
function runEffects(
  deps: SubmitServiceDeps,
  seat: SeatName,
  effects: readonly SubmitEffect[],
  waitingBefore: Waiting | undefined,
): EffectsRun {
  let waiting = waitingBefore;
  let next: SubmitInput | undefined;
  for (const effect of effects) {
    switch (effect.kind) {
      case "sendKeys": {
        waiting = undefined;
        const sent = send(deps, seat, effect.keys);
        if (sent.kind === "inputRefused") {
          // The seat lives: the machine's seatGone would say it does not. The loop ends with the refusal itself.
          return { waiting, next, concluded: err(sent) };
        }
        next = sent;
        break;
      }
      case "awaitInput":
        waiting = startWaiting(deps, effect);
        break;
      case "finish":
        return { waiting, next, concluded: conclude(deps, seat, effect.outcome) };
      case "rejected":
        throw new Error(`submit machine rejected ${effect.event} in ${effect.state}`);
      default: {
        const unreachable: never = effect;
        throw new Error(`unreachable submit effect ${JSON.stringify(unreachable)}`);
      }
    }
  }
  return { waiting, next, concluded: undefined };
}

/** The input the machine gets next: what the effects produced, or else what the open wait sees. */
async function nextInputOf(
  deps: SubmitServiceDeps,
  seat: SeatName,
  state: SubmitState,
  run: EffectsRun,
): Promise<SubmitInput> {
  if (run.next !== undefined) {
    return run.next;
  }
  if (run.waiting === undefined) {
    throw new Error(`submit machine stopped in ${state.kind} with nothing to wait for`);
  }
  return await observe(deps, seat, run.waiting);
}

interface SubmitTargetOptions {
  isCurrent?(): boolean;
}

/** No acknowledged write yet, a paste (zero Enters), or a paste followed by Enter. */
interface HeldTurn {
  readonly target: SubmitTargetOptions | undefined;
  attempts?: number;
}

async function runLoop(
  deps: SubmitServiceDeps,
  seat: SeatName,
  text: string,
  turn?: HeldTurn,
): Promise<Result<SubmitReceipt, SubmitFailure>> {
  let state: SubmitState = { kind: "idle" };
  let input: SubmitInput = {
    kind: "submitRequested",
    request: { text, limits: deps.limits, echoPattern: deps.echoPatternOf?.(seat) },
  };
  let waiting: Waiting | undefined;
  for (;;) {
    const { state: nextState, effects } = transitionSubmit(state, input);
    state = nextState;
    // The messaging turn serializes writers, not seat lifetimes. A screen wait can outlive its episode.
    if (turn?.target?.isCurrent?.() === false) {
      return err({ kind: "seatGone", seat });
    }
    const run = runEffects(deps, seat, effects, waiting);
    // Record accepted bytes before yielding. The next observation, even the final hash, may lose the seat.
    if (turn !== undefined && run.next?.kind === "bytesSent") {
      turn.attempts = attemptOf(state);
    }
    if (run.concluded !== undefined) {
      return run.concluded;
    }
    ({ waiting } = run);
    input = await nextInputOf(deps, seat, state, run);
  }
}

/** A held turn can lose its screen or throw after writing. Neither proves the program missed the input. */
type HeldTurnFailure =
  | Exclude<SubmitFailure, SeatInputRefused>
  /** The terminal took no key and the seat lives: nothing was typed, so a resend is safe. */
  | { readonly kind: "inputNotTaken"; readonly reason: string }
  | { readonly kind: "actuationUncertain"; readonly attempts: number; readonly cause?: unknown };

type HeldTurnResult = Result<SubmitReceipt, HeldTurnFailure>;

/**
 * What a failed held turn tells its caller. `attempts` is set once the terminal took a write, which is typed for good.
 * A refusal before any write, for a reason known before anything was sent, typed nothing. `holderLost` is not known,
 * even on the first paste, and a refusal after a taken write leaves that write typed: both are uncertain.
 */
function heldFailureOf(failure: SubmitFailure, attempts: number | undefined): HeldTurnFailure {
  if (failure.kind === "inputRefused") {
    if (refusalEffect(failure.reason, attempts !== undefined) === "untyped") {
      return {
        kind: "inputNotTaken",
        reason: `the terminal took no key (${failure.reason}), so nothing was typed`,
      };
    }
    return { kind: "actuationUncertain", attempts: attempts ?? 0 };
  }
  if (attempts === undefined) {
    return failure;
  }
  return { kind: "actuationUncertain", attempts };
}

export interface SubmitServiceDeps {
  /** Types without taking the seat's input turn: the loop holds that turn already, or its caller does. */
  readonly keyboard: SeatKeyboard;
  readonly screen: ScreenObserver;
  readonly clock: Clock;
  readonly limits: SubmitLimits;
  /** Optional profile data for a program that summarizes long pasted input. */
  echoPatternOf?(seat: SeatName): RegExp | undefined;
  /** The one gate every writer to a seat shares, so no other writer's keys land inside a loop. */
  readonly seatInput: SeatInputGate;
}

/** The outcomes the verb answers with `ok: true` and its `submitted` flag (`server/Dispatch.kt:990-996`). */
export interface SubmitReceiptOutcome extends SubmitOutcome {
  readonly kind: Exclude<SubmitOutcome["kind"], "seatGone" | "pasteMarkerInText">;
}

export interface SubmitReceipt {
  readonly outcome: SubmitReceiptOutcome;
  /** The frame's hash once the loop ended, as the legacy reads it last (`submit/ClosedLoop.kt:166-171`). */
  readonly screenHash: ScreenHash;
}

/**
 * The outcomes that are not a submit reply: the seat is gone, its terminal refused a write while the seat lives (keys
 * taken before that stay typed), or the text would break out of paste mode.
 */
export type SubmitFailure = SeatGone | SeatInputRefused | { readonly kind: "pasteMarkerInText" };

export interface SubmitService {
  /** The closed loop in the seat's input turn: it starts once every earlier writer is done, and none types into it. */
  submit(seat: SeatName, text: string): Promise<Result<SubmitReceipt, SubmitFailure>>;
  /**
   * The same loop for a caller that already holds the seat's input turn, as the messaging pump does around its
   * whole actuation. Taking the turn again from inside it would wait on itself forever.
   */
  submitInHeldTurn(seat: SeatName, text: string, target?: SubmitTargetOptions): Promise<HeldTurnResult>;
  /**
   * True while the seat's input is drawn and holds text, read as the loop would read it, with nothing typed. False
   * for an input that is empty, not drawn, or cannot be read, which the loop itself then reports.
   */
  holdsDraft(seat: SeatName): boolean;
}

/**
 * Runs the closed-loop submit machine (06-state-machines.md section 3) against one seat: it sends the
 * keys the machine asks for and feeds back what the screen shows. A wait reads the input line at once,
 * as the legacy checks before it sleeps (`submit/ClosedLoop.kt:67-71`), then again on each frame change
 * or poll tick, and once more at the deadline.
 */
export function createSubmitService(deps: SubmitServiceDeps): SubmitService {
  return {
    submit: (seat: SeatName, text: string): Promise<Result<SubmitReceipt, SubmitFailure>> =>
      deps.seatInput.exclusive(seat, () => runLoop(deps, seat, text)),
    submitInHeldTurn: async (
      seat: SeatName,
      text: string,
      target?: SubmitTargetOptions,
    ): Promise<HeldTurnResult> => {
      const turn: HeldTurn = { target };
      try {
        const result = await runLoop(deps, seat, text, turn);
        if (result.ok) {
          return result;
        }
        return err(heldFailureOf(result.error, turn.attempts));
      } catch (cause) {
        if (turn.attempts === undefined) {
          throw cause;
        }
        return err({ kind: "actuationUncertain", attempts: turn.attempts, cause });
      }
    },
    holdsDraft: (seat: SeatName): boolean => {
      const input = deps.screen.readInputLine(seat);
      return input.ok && input.value !== INPUT_UNAVAILABLE && !isInputEmpty(input.value);
    },
  };
}
