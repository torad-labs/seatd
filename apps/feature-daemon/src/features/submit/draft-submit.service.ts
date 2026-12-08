import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatInputGate } from "#kernel/seat-input-gate.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { transitionDraftSubmit } from "./draft-submit.machine.ts";
import type {
  DraftSubmitEffect,
  DraftSubmitInput,
  DraftSubmitMachineOutcome,
  DraftSubmitState,
} from "./draft-submit.types.ts";
import {
  type InputWatchDeps,
  observeInput,
  sendKeys,
  startWaiting,
  type Waiting,
} from "./input-watch.service.ts";
import type { ScreenHash, SeatGone, SubmitLimits } from "./submit.types.ts";

/** What one step's effects came to: the input they produced at once, the wait now open, or the end. */
interface EffectsRun {
  readonly next: DraftSubmitInput | undefined;
  readonly waiting: Waiting | undefined;
  readonly concluded: DraftSubmitMachineOutcome | undefined;
}

function runEffects(
  deps: InputWatchDeps,
  options: { readonly seat: SeatName; readonly waiting: Waiting | undefined },
  effects: readonly DraftSubmitEffect[],
): EffectsRun {
  let { waiting } = options;
  let next: DraftSubmitInput | undefined;
  for (const effect of effects) {
    switch (effect.kind) {
      case "sendKeys":
        waiting = undefined;
        next = sendKeys(deps, { seat: options.seat, keys: effect.keys });
        break;
      case "awaitInput":
        waiting = startWaiting(deps, effect);
        break;
      case "finish":
        return { next, waiting, concluded: effect.outcome };
      case "rejected":
        throw new Error(`draft-submit machine rejected ${effect.event} in ${effect.state}`);
      default: {
        const unreachable: never = effect;
        throw new Error(`unreachable draft-submit effect ${JSON.stringify(unreachable)}`);
      }
    }
  }
  return { next, waiting, concluded: undefined };
}

/** The input the machine gets next: what the effects produced, or else what the open wait sees. */
async function nextInputOf(
  deps: InputWatchDeps,
  options: { readonly seat: SeatName; readonly state: DraftSubmitState },
  run: EffectsRun,
): Promise<DraftSubmitInput> {
  if (run.next !== undefined) {
    return run.next;
  }
  if (run.waiting === undefined) {
    throw new Error(`draft-submit machine stopped in ${options.state.kind} with nothing to wait for`);
  }
  return await observeInput(deps, { seat: options.seat, waiting: run.waiting });
}

async function runMachine(
  deps: InputWatchDeps,
  seat: SeatName,
  limits: SubmitLimits,
): Promise<DraftSubmitMachineOutcome> {
  let state: DraftSubmitState = { kind: "idle" };
  let input: DraftSubmitInput = { kind: "requested", limits };
  let waiting: Waiting | undefined;
  for (;;) {
    const { state: nextState, effects } = transitionDraftSubmit(state, input);
    state = nextState;
    const run = runEffects(deps, { seat, waiting }, effects);
    if (run.concluded !== undefined) {
      return run.concluded;
    }
    ({ waiting } = run);
    input = await nextInputOf(deps, { seat, state }, run);
  }
}

async function submitInTurn(
  deps: DraftSubmitServiceDeps,
  seat: SeatName,
): Promise<Result<DraftSubmitReceipt, DraftSubmitFailure>> {
  const present = deps.screen.readHash(seat);
  if (!present.ok) {
    return err(present.error);
  }
  if (!deps.hasInputBox(seat)) {
    return err({ kind: "noInputBox" });
  }
  const outcome = await runMachine(deps, seat, deps.limits);
  const { kind } = outcome;
  if (kind === "seatGone") {
    return err({ kind, seat });
  }
  const hash = deps.screen.readHash(seat);
  if (!hash.ok) {
    return err(hash.error);
  }
  return ok({ outcome: kind, enterPresses: outcome.enterPresses, screenHash: hash.value });
}

export interface DraftSubmitServiceDeps extends InputWatchDeps {
  /** The closed loop's numbers: how long the box is watched after Enter, and how often it is read. */
  readonly limits: SubmitLimits;
  /** The one gate every writer to a seat shares, so no other writer's keys land inside the submit. */
  readonly seatInput: SeatInputGate;
  /** Whether the seat's harness profile names its input box: without one, seatd cannot read where its input is. */
  hasInputBox(seat: SeatName): boolean;
}

/** How a draft submit ended, its Enter presses (0 or 1) and the frame's hash once it ended. */
export interface DraftSubmitReceipt {
  readonly outcome: Exclude<DraftSubmitMachineOutcome["kind"], "seatGone">;
  readonly enterPresses: number;
  readonly screenHash: ScreenHash;
}

/** The ends that are not a reply: the seat is gone, or its profile names no input box, so nothing was sent. */
export type DraftSubmitFailure = SeatGone | { readonly kind: "noInputBox" };

export interface DraftSubmitService {
  /**
   * Submits the text already in the seat's input box, in the seat's input turn: one look at the frame, then at most
   * one Enter, only when that frame showed the box drawn, holding text, with no dialog. It never types, edits or
   * clears text. `submitted` means the box read empty after that Enter, not that the program started a turn.
   */
  submitDraft(seat: SeatName): Promise<Result<DraftSubmitReceipt, DraftSubmitFailure>>;
}

/**
 * Runs the draft-submit machine against one seat inside its input turn, the way the turn entry runs its machine: the
 * keys it asks for go through the keyboard, and each wait reads the box at once, then on each frame change or poll
 * tick, and once more at the deadline.
 */
export function createDraftSubmitService(deps: DraftSubmitServiceDeps): DraftSubmitService {
  return {
    submitDraft: (seat: SeatName): Promise<Result<DraftSubmitReceipt, DraftSubmitFailure>> =>
      deps.seatInput.exclusive(seat, () => submitInTurn(deps, seat)),
  };
}
