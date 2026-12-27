import type { DoneRepository } from "#features/done/done.repository.ts";
import type { ClearedWork } from "#features/done/done.types.ts";
import type {
  DraftSubmitFailure,
  DraftSubmitReceipt,
  DraftSubmitRequest,
  DraftSubmitService,
} from "#features/submit/draft-submit.service.ts";
import type { SubmitFailure, SubmitReceipt } from "#features/submit/submit.service.ts";
import type { SeatClosing } from "#features/submit/submit.types.ts";
import { refusalEffect } from "#kernel/input-refusal.ts";
import { err, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { ServerSeats, ServerSubmit } from "#server/feature-ports.port.ts";

/*
 * The submit verbs as a seat's own Done sees them (docs/architecture.md, "A seat's own Done"). A turn a host enters
 * through `submit`, or through a `submitDraft` that names the draft to enter, is input for the seat's run and carries
 * no work id, so it clears the run's current work as a message without one does. An extension entering a turn through
 * `FeatureServices.submit` (or `FeatureServices.draftSubmit` with a draft) passes through this wrapper and clears the
 * work on purpose for the same reason.
 *
 * A run that has recorded its Done refuses both verbs with `seatClosing` before clearing work or pressing any key.
 * Otherwise the work is cleared when the request is taken, before any key is sent, so a Done for the earlier work
 * that arrives while the turn is being typed is refused rather than closing the run over it; if the outcome shows no
 * key was sent and no other input changed the run's work since (and no Done was recorded), that work is restored.
 */

/** The two submit services the server's verbs call. */
interface ServerSubmits {
  readonly submit: ServerSubmit;
  readonly draftSubmit: DraftSubmitService;
}

/** What the gate reads and writes: the seats' live runs, and where each run's result and current work are kept. */
interface SubmitGate {
  /** Absent in a daemon that records no Done: its submit services are then the seats' own. */
  readonly results: Pick<DoneRepository, "get" | "clearWork" | "restoreWork"> | undefined;
  readonly seats: Pick<ServerSeats, "liveRun" | "seatOf">;
}

type TurnTaken =
  | { readonly kind: "closing"; readonly failure: SeatClosing }
  | { readonly kind: "taken"; readonly cleared: ClearedWork | undefined };

/** Refuses a closing run, or clears the current work of the seat's live run before an untagged turn is entered. */
function takeTurn(gate: SubmitGate, name: SeatName): TurnTaken {
  const { results } = gate;
  if (results === undefined) {
    return { kind: "taken", cleared: undefined };
  }
  const seat = gate.seats.seatOf(name);
  const episode = gate.seats.liveRun(seat);
  if (episode === undefined) {
    return { kind: "taken", cleared: undefined };
  }
  if (results.get(episode) !== undefined) {
    return { kind: "closing", failure: { kind: "seatClosing", seat, episode } };
  }
  return { kind: "taken", cleared: results.clearWork(episode) };
}

function restoreIfLive(gate: SubmitGate, name: SeatName, cleared: ClearedWork | undefined): void {
  if (cleared === undefined) {
    return;
  }
  if (gate.seats.liveRun(gate.seats.seatOf(name)) !== cleared.episode) {
    return;
  }
  gate.results?.restoreWork(cleared);
}

function isUntypedSubmit(result: Result<SubmitReceipt, SubmitFailure>): boolean {
  if (result.ok) {
    const { kind } = result.value.outcome;
    return kind === "inputNotEmpty" || kind === "inputUnavailable";
  }
  // `inputRefused` on `submit` does not say whether an earlier paste landed before Enter was refused.
  return result.error.kind === "pasteMarkerInText" || result.error.kind === "inputNotTaken";
}

function isUntypedDraftSubmit(result: Result<DraftSubmitReceipt, DraftSubmitFailure>): boolean {
  if (result.ok) {
    return result.value.enterPresses === 0;
  }
  if (result.error.kind === "noInputBox") {
    return true;
  }
  // `submitDraft` sends at most one key (Enter), so an untyped refusal before it proves nothing was pressed.
  return result.error.kind === "inputRefused" && refusalEffect(result.error.reason, false) === "untyped";
}

/**
 * The submit services, each refusing a closing run and clearing its seat's current work before it enters a turn,
 * restoring it if the outcome shows no key was sent and nothing else moved the work since. A `submitDraft` without a
 * draft is a look that presses nothing, clears nothing, and is not blocked by `seatClosing`.
 */
function submitsMovingWork(gate: SubmitGate, inner: ServerSubmits): ServerSubmits {
  return {
    submit: {
      submit: async (
        seat: SeatName,
        text: string,
        options?: { readonly connectionLost: AbortSignal | undefined },
      ): Promise<Result<SubmitReceipt, SubmitFailure>> => {
        const turn = takeTurn(gate, seat);
        if (turn.kind === "closing") {
          return err(turn.failure);
        }
        const result = await inner.submit.submit(seat, text, options);
        if (isUntypedSubmit(result)) {
          restoreIfLive(gate, seat, turn.cleared);
        }
        return result;
      },
    },
    draftSubmit: {
      submitDraft: async (
        request: DraftSubmitRequest,
      ): Promise<Result<DraftSubmitReceipt, DraftSubmitFailure>> => {
        if (request.draft === undefined) {
          return inner.draftSubmit.submitDraft(request);
        }
        const turn = takeTurn(gate, request.seat);
        if (turn.kind === "closing") {
          return err(turn.failure);
        }
        const result = await inner.draftSubmit.submitDraft(request);
        if (isUntypedDraftSubmit(result)) {
          restoreIfLive(gate, request.seat, turn.cleared);
        }
        return result;
      },
    },
  };
}

export { submitsMovingWork };
