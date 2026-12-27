import type { HarnessProfile } from "#features/harnesses/harness.types.ts";
import { pipeTurnLine } from "#features/harnesses/pipe-turn.policy.ts";
import type {
  InputNotTaken,
  LauncherWait,
  SubmitPort,
  SubmitReceipt,
} from "#features/messaging/submit.port.ts";
import type { SeatService } from "#features/seats/seat.service.ts";
import type { PipeInputs } from "#features/seats/seat-pipe-input.service.ts";
import type { SubmitService } from "#features/submit/submit.service.ts";
import type { Clock } from "#kernel/clock.port.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatInputGate } from "#kernel/seat-input-gate.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { ServerSubmit } from "#server/feature-ports.port.ts";

/** A pipe seat has no screen, so its submit has no frame to hash. */
const NO_SCREEN_HASH = 0;
/** One line handed over is the whole submit: there is no Enter to repeat. */
const ONE_ATTEMPT = 1;
/** How often a submit offers its turn again to a launcher that may take it later. */
const OFFER_AGAIN_MS = 250;

/** What a seat's submit is chosen from: its kind, the closed loop for a terminal, and its harness's profile. */
interface SubmitChoice {
  readonly seats: Pick<SeatService, "isPipeSeat" | "pipes">;
  readonly submit: Pick<SubmitService, "submitInHeldTurn">;
  harnessOf(seat: SeatName): HarnessProfile | undefined;
}

/**
 * A person's own turn to a pipe seat (docs/architecture.md): the line its program reads as one, from its profile's
 * `pipeTurn`, handed to its launcher to write between its caller's lines. A line the launcher never took reached
 * nothing: it waits when the launcher may take it later (`wait`), and fails when it never can. A line it took may have been read, written or not, so the
 * transcript decides, as it does for a paste: a line is never `submitted`, which would let a short one stand
 * confirmed with no transcript to show it.
 */
async function submitPipeTurn(
  deps: {
    readonly inputs: PipeInputs;
    harnessOf(seat: SeatName): HarnessProfile | undefined;
  },
  seat: SeatName,
  input: {
    readonly text: string;
    readonly session: EpisodeId | undefined;
    readonly signal?: AbortSignal;
  },
): Promise<Result<SubmitReceipt, InputNotTaken>> {
  const { text, session } = input;
  const turn = deps.harnessOf(seat)?.pipeTurn;
  if (turn === undefined) {
    return err({ kind: "inputNotTaken", reason: "pipe seat: its program's profile names no pipeTurn" });
  }
  const offered = await deps.inputs.offer(seat, pipeTurnLine(turn, text), { session, signal: input.signal });
  if (offered.kind === "notTaken") {
    return err({
      kind: "inputNotTaken",
      reason: `pipe seat: ${offered.reason}`,
      wait: offered.wait,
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

/** Only a line the launcher explicitly left untaken can be offered again. */
function submitUntil(
  clock: Pick<Clock, "setTimer">,
  signal: AbortSignal,
  offerOnce: () => ReturnType<typeof submitPipeTurn>,
): ReturnType<typeof submitPipeTurn> {
  const { promise, resolve, reject } = Promise.withResolvers<Awaited<ReturnType<typeof submitPipeTurn>>>();
  const attempt = (): void => {
    if (signal.aborted) {
      resolve(err({ kind: "inputNotTaken", reason: "the submit connection ended before handoff" }));
      return;
    }
    offerOnce()
      .then((handed) => {
        if (handed.ok || handed.error.wait === undefined) {
          resolve(handed);
        } else {
          clock.setTimer(OFFER_AGAIN_MS, attempt);
        }
      })
      .catch(reject);
  };
  attempt();
  return promise;
}

/**
 * The submit verb's submit. A pipe seat has no screen to type into, so its turn goes in as `send-message` sends one:
 * the line its program reads as a person's own, once its launcher takes it. A launcher that is not asking yet, that has
 * another line first or that is replacing its program is waited for, while the same session and caller remain. A line the
 * launcher wrote is `submitted`, and one it took and never confirmed is not, as an Enter whose input was never seen to
 * clear.
 */
function createServerSubmit(
  choice: SubmitChoice & {
    readonly submit: Pick<SubmitService, "submit">;
    readonly seatInput: SeatInputGate;
  },
  clock: Pick<Clock, "monotonicMs" | "setTimer">,
): ServerSubmit {
  const { inputs } = choice.seats.pipes;
  return {
    submit: (
      seat: SeatName,
      text: string,
      options?: { readonly connectionLost: AbortSignal | undefined },
    ): ReturnType<ServerSubmit["submit"]> => {
      if (!choice.seats.isPipeSeat(seat)) {
        return choice.submit.submit(seat, text);
      }
      const session = inputs.sessionOf(seat);
      const signal = AbortSignal.any(
        [options?.connectionLost, inputs.quiesced].filter((end) => end !== undefined),
      );
      return choice.seatInput.exclusive(seat, async (): ReturnType<ServerSubmit["submit"]> => {
        if (
          session === undefined ||
          session !== inputs.sessionOf(seat) ||
          !(await inputs.untilAsking(seat, signal))
        ) {
          return err({
            kind: "inputNotTaken",
            reason: "the session or submit connection ended before handoff",
          });
        }
        const handed = await submitUntil(clock, signal, () =>
          submitPipeTurn({ inputs, harnessOf: choice.harnessOf }, seat, { text, session, signal }),
        );
        if (!handed.ok) {
          return err({ kind: handed.error.kind, reason: handed.error.reason });
        }
        const { outcome, screenHash } = handed.value;
        if (outcome.kind === "written") {
          return ok({ outcome: { kind: "submitted", attempts: outcome.attempts }, screenHash });
        }
        return ok({ outcome: { kind: "inputNeverCleared", attempts: outcome.attempts }, screenHash });
      });
    },
  };
}

/** Whether the seat is a pipe seat whose program's profile names the line it reads as a person's own turn. */
function takesPipeTurns(choice: SubmitChoice, seat: SeatName): boolean {
  return choice.seats.isPipeSeat(seat) && choice.harnessOf(seat)?.pipeTurn !== undefined;
}

/** Why a pipe seat's launcher takes no turn sent to `session` now, though it may later. */
function launcherWaitOf(
  inputs: Pick<PipeInputs, "refusalOf">,
  seat: SeatName,
  session: EpisodeId | undefined,
): LauncherWait | undefined {
  const refusal = inputs.refusalOf(seat, { session });
  if (refusal?.wait === undefined) {
    return undefined;
  }
  return { wait: refusal.wait, reason: `pipe seat: ${refusal.reason}` };
}

export { createServerSubmit, launcherWaitOf, submitPipeTurn, submitTo, takesPipeTurns };
