import type { DoneRepository } from "#features/done/done.repository.ts";
import type {
  DraftSubmitFailure,
  DraftSubmitReceipt,
  DraftSubmitRequest,
  DraftSubmitService,
} from "#features/submit/draft-submit.service.ts";
import type { SubmitFailure, SubmitReceipt } from "#features/submit/submit.service.ts";
import type { Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { ServerSeats, ServerSubmit } from "#server/feature-ports.port.ts";

/*
 * The submit verbs as a seat's own Done sees them (docs/architecture.md, "A seat's own Done"). A turn a host enters
 * through `submit`, or through a `submitDraft` that names the draft to enter, is input for the seat's run and carries
 * no work id, so it clears the run's current work as a message without one does. The work is cleared when the request
 * is taken, before any key is sent: a Done for the earlier work that arrives while the turn is being typed is refused
 * rather than closing the run over it.
 */

/** The two submit services the server's verbs call. */
interface ServerSubmits {
  readonly submit: ServerSubmit;
  readonly draftSubmit: DraftSubmitService;
}

/** What the gate reads and writes: the seats' live runs, and where each run's current work is kept. */
interface SubmitGate {
  /** Absent in a daemon that records no Done: its submit services are then the seats' own. */
  readonly results: Pick<DoneRepository, "clearWork"> | undefined;
  readonly seats: Pick<ServerSeats, "liveRun" | "seatOf">;
}

/** Clears the current work of the seat's live run: the turn about to be entered carries no work id. */
function turnTaken(gate: SubmitGate, name: SeatName): void {
  const episode = gate.seats.liveRun(gate.seats.seatOf(name));
  if (episode !== undefined) {
    gate.results?.clearWork(episode);
  }
}

/**
 * The submit services, each clearing its seat's current work before it enters a turn. A `submitDraft` without a draft
 * is a look that presses nothing, and clears nothing.
 */
function submitsMovingWork(gate: SubmitGate, inner: ServerSubmits): ServerSubmits {
  return {
    submit: {
      submit: (seat: SeatName, text: string): Promise<Result<SubmitReceipt, SubmitFailure>> => {
        turnTaken(gate, seat);
        return inner.submit.submit(seat, text);
      },
    },
    draftSubmit: {
      submitDraft: (request: DraftSubmitRequest): Promise<Result<DraftSubmitReceipt, DraftSubmitFailure>> => {
        if (request.draft !== undefined) {
          turnTaken(gate, request.seat);
        }
        return inner.draftSubmit.submitDraft(request);
      },
    },
  };
}

export { submitsMovingWork };
