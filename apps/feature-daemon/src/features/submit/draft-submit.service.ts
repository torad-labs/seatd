import { DRAFT_ID_DIGITS } from "@seatd/protocol/verb-submit-draft";
import type { SeatInputRefused } from "#kernel/input-refusal.ts";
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
  startWaiting,
  typeKeys,
  type Waiting,
} from "./input-watch.service.ts";
import type { InputLine, ScreenHash, SeatClosing, SeatGone, SubmitLimits } from "./submit.types.ts";

/** What one step's effects came to: the input they produced at once, the wait now open, or the end. */
interface EffectsRun {
  readonly next: DraftSubmitInput | undefined;
  readonly waiting: Waiting | undefined;
  readonly concluded: DraftSubmitMachineOutcome | SeatInputRefused | undefined;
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
      case "sendKeys": {
        waiting = undefined;
        const sent = typeKeys(deps, { seat: options.seat, keys: effect.keys });
        if (sent.kind === "inputRefused") {
          // The seat lives: the machine's seatGone would say it ended. The submit ends with the refusal itself.
          return { next, waiting, concluded: sent };
        }
        next = sent;
        break;
      }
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

/** The id of the box's text: the first hex digits of its SHA-256, so a press names exactly the text a look saw. */
function draftIdOf(deps: DraftSubmitServiceDeps, text: InputLine): string {
  return deps.sha256(text).slice(0, DRAFT_ID_DIGITS);
}

/**
 * The input the machine gets next: what the effects produced, or else what the open wait sees, with its draft's id and
 * whether the box showed all of it, read in the same turn as the text.
 */
async function nextInputOf(
  deps: DraftSubmitServiceDeps,
  options: { readonly seat: SeatName; readonly state: DraftSubmitState },
  run: EffectsRun,
): Promise<DraftSubmitInput> {
  if (run.next !== undefined) {
    return run.next;
  }
  if (run.waiting === undefined) {
    throw new Error(`draft-submit machine stopped in ${options.state.kind} with nothing to wait for`);
  }
  const seen = await observeInput(deps, { seat: options.seat, waiting: run.waiting });
  if (seen.kind === "seatGone") {
    return seen;
  }
  return {
    ...seen,
    draftId: draftIdOf(deps, seen.inputLine),
    isScrolledPastStart: deps.isInputBoxScrolled(options.seat),
  };
}

async function runMachine(
  deps: DraftSubmitServiceDeps,
  seat: SeatName,
  expected: string | undefined,
): Promise<DraftSubmitMachineOutcome | SeatInputRefused> {
  let state: DraftSubmitState = { kind: "idle" };
  let input: DraftSubmitInput = { kind: "requested", limits: deps.limits, expected };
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

/**
 * Once the machine ran, the seat answers with what happened, never as gone: a seat that ended on the Enter is
 * `seatEnded`, and one gone just after the last look keeps the hash of the frame read before the machine ran.
 */
async function submitInTurn(
  deps: DraftSubmitServiceDeps,
  request: DraftSubmitRequest,
): Promise<Result<DraftSubmitReceipt, DraftSubmitFailure>> {
  const { seat } = request;
  const before = deps.screen.readHash(seat);
  if (!before.ok) {
    return err(before.error);
  }
  if (!deps.hasInputBox(seat)) {
    return err({ kind: "noInputBox" });
  }
  const outcome = await runMachine(deps, seat, request.draft);
  if (outcome.kind === "inputRefused") {
    return err(outcome);
  }
  if (outcome.kind === "seatGone") {
    return err({ kind: "seatGone", seat });
  }
  const after = deps.screen.readHash(seat);
  let screenHash = before.value;
  if (after.ok) {
    screenHash = after.value;
  }
  return ok({ ...outcome, screenHash });
}

export interface DraftSubmitServiceDeps extends InputWatchDeps {
  /** The closed loop's numbers: how long the box is watched after Enter, and how often it is read. */
  readonly limits: SubmitLimits;
  /** The one gate every writer to a seat shares, so no other writer's keys land inside the submit. */
  readonly seatInput: SeatInputGate;
  /** Whether the seat's harness profile names its input box: without one, seatd cannot read where its input is. */
  hasInputBox(seat: SeatName): boolean;
  /**
   * Whether the seat's box is drawn scrolled past its text's start, so the text read is only the rows shown: a draft
   * read then is reported as scrolled past its start.
   */
  isInputBoxScrolled(seat: SeatName): boolean;
  /** SHA-256 of the text's UTF-8 bytes, as lowercase hex: the source of a draft's id. */
  sha256(text: string): string;
}

/** The seat, and, to press, the id of the draft the caller saw and decided should go; absent, it only looks. */
export interface DraftSubmitRequest {
  readonly seat: SeatName;
  readonly draft: string | undefined;
}

/** How a draft submit ended, its Enter presses (0 or 1), the draft it reports, and the last frame read of the seat. */
export type DraftSubmitReceipt = Exclude<DraftSubmitMachineOutcome, { readonly kind: "seatGone" }> & {
  readonly screenHash: ScreenHash;
};

/**
 * The ends that are not a reply: the seat is gone before any key, its live run recorded its Done and is ending, its
 * terminal refused the key while the seat lives (`holderLost` leaves it unknown whether the Enter arrived), or its
 * profile names no input box.
 */
export type DraftSubmitFailure = SeatGone | SeatClosing | SeatInputRefused | { readonly kind: "noInputBox" };

export interface DraftSubmitService {
  /**
   * In the seat's input turn, one look at the frame. Without `draft` it reports the box's text and id and presses
   * nothing. With `draft` it presses Enter once at most, only when that frame showed the box drawn, holding the text
   * with that id, with no dialog, then watches the box empty. It never types, edits or clears text. `submitted` means
   * the box read empty after that Enter, not that the program started a turn, nor whose text it was.
   */
  submitDraft(request: DraftSubmitRequest): Promise<Result<DraftSubmitReceipt, DraftSubmitFailure>>;
}

/**
 * Runs the draft-submit machine against one seat inside its input turn, the way the turn entry runs its machine: the
 * keys it asks for go through the keyboard, and each wait reads the box at once, then on each frame change or poll
 * tick, and once more at the deadline.
 */
export function createDraftSubmitService(deps: DraftSubmitServiceDeps): DraftSubmitService {
  return {
    submitDraft: (request: DraftSubmitRequest): Promise<Result<DraftSubmitReceipt, DraftSubmitFailure>> =>
      deps.seatInput.exclusive(request.seat, () => submitInTurn(deps, request)),
  };
}
