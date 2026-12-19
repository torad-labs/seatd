import type { HarnessProfile } from "#features/harnesses/harness.types.ts";
import { pipeTurnLine } from "#features/harnesses/pipe-turn.policy.ts";
import type { SubmitPort } from "#features/messaging/submit.port.ts";
import type { SeatService } from "#features/seats/seat.service.ts";
import type { PipeInputs } from "#features/seats/seat-pipe-input.service.ts";
import type { SubmitService } from "#features/submit/submit.service.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { err, ok } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";

/** A pipe seat has no screen, so its submit has no frame to hash. */
const NO_SCREEN_HASH = 0;
/** One line handed over is the whole submit: there is no Enter to repeat. */
const ONE_ATTEMPT = 1;

/** What a seat's submit is chosen from: its kind, the closed loop for a terminal, and its harness's profile. */
interface SubmitChoice {
  readonly seats: Pick<SeatService, "isPipeSeat" | "pipes">;
  readonly submit: Pick<SubmitService, "submitInHeldTurn">;
  harnessOf(seat: SeatName): HarnessProfile | undefined;
}

/**
 * A person's own turn to a pipe seat (32-pipe-seats.md): the line its program reads as one, from its profile's
 * `pipeTurn`, handed to its launcher to write between its caller's lines. A line the launcher never took reached
 * nothing, so the row fails and a resend is safe. A line it took may have been read, written or not, so the
 * transcript decides, as it does for a paste: a line is never `submitted`, which would let a short one stand
 * confirmed with no transcript to show it.
 */
async function submitPipeTurn(
  deps: {
    readonly inputs: PipeInputs;
    harnessOf(seat: SeatName): HarnessProfile | undefined;
  },
  seat: SeatName,
  input: { readonly text: string; readonly session: EpisodeId | undefined },
): ReturnType<SubmitPort["submit"]> {
  const { text, session } = input;
  const turn = deps.harnessOf(seat)?.pipeTurn;
  if (turn === undefined) {
    return err({ kind: "inputNotTaken", reason: "pipe seat: its program's profile names no pipeTurn" });
  }
  const offered = await deps.inputs.offer(seat, pipeTurnLine(turn, text), { session });
  if (offered.kind === "notTaken") {
    return err({
      kind: "inputNotTaken",
      reason: `pipe seat: ${offered.reason}`,
      ...(offered.failureKind !== undefined && { failureKind: offered.failureKind }),
    });
  }
  // Written to the program's input is not read by it, so it is never `submitted`: only the transcript says it was read.
  return ok({ outcome: { kind: offered.kind, attempts: ONE_ATTEMPT }, screenHash: NO_SCREEN_HASH });
}

/** A terminal seat's closed loop, or a pipe seat's turn line. Messaging holds the seat's input turn around either. */
function submitTo(
  choice: SubmitChoice,
  seat: SeatName,
  turn: { readonly text: string; readonly sent: Parameters<SubmitPort["submit"]>[2] },
): ReturnType<SubmitPort["submit"]> {
  if (choice.seats.isPipeSeat(seat)) {
    // A turn that names no session it was sent to cannot be shown to be this session's, so it is never handed over.
    return submitPipeTurn({ inputs: choice.seats.pipes.inputs, harnessOf: choice.harnessOf }, seat, {
      text: turn.text,
      session: turn.sent?.session,
    });
  }
  return choice.submit.submitInHeldTurn(seat, turn.text, turn.sent);
}

/** Whether the seat is a pipe seat whose program's profile names the line it reads as a person's own turn. */
function takesPipeTurns(choice: SubmitChoice, seat: SeatName): boolean {
  return choice.seats.isPipeSeat(seat) && choice.harnessOf(seat)?.pipeTurn !== undefined;
}

export { submitPipeTurn, submitTo, takesPipeTurns };
