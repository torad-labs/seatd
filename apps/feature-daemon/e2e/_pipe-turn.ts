import { awaitDelivery, awaitValue } from "./_awaits.ts";
import { type BootedDaemon, unwrap } from "./_harness.ts";

/*
 * A person's turn to a pipe seat after a restart, shared by the restart e2e tests. A daemon that has just started
 * has not heard its launcher ask for input yet, and a launcher that is slow in real time can miss the daemon's window
 * while the test moves the manual clock on. Both refusals leave the turn unwritten (seat-pipe-input.service.ts
 * refuses in `offer` before any line is pending), so the turn is sent again; anything else that fails the turn ends the
 * test with the delivery row's own reason.
 */

/** What the daemon says when a launcher has not asked it for input, once ever or not for longer than its window. */
const NEVER_ASKED = "has never asked for input";
const NOT_ASKED_IN = "has not asked for input in";
const TAKEN_STATES: readonly string[] = ["actuated", "confirmed"];
const ENDED_STATES: readonly string[] = [...TAKEN_STATES, "unverifiable", "failed"];

interface Turn {
  readonly seat: string;
  readonly words: string;
}

/** Whether a failed turn's reason is a launcher that was not asking, a refusal that wrote nothing. */
function isUnaskedRefusal(reason: string | undefined): boolean {
  return reason !== undefined && (reason.includes(NEVER_ASKED) || reason.includes(NOT_ASKED_IN));
}

/**
 * Sends his words as a person's own turn to the seat, and again while its launcher is not asking, until its launcher
 * takes the turn. Answers the delivery's state, `actuated` or `confirmed`. Any other end of the delivery throws with
 * its state and failure reason, so a real failure names itself.
 */
async function turnTo(daemon: Pick<BootedDaemon, "root" | "host">, turn: Turn): Promise<string> {
  let lastRefusal: string | undefined;
  try {
    return await awaitValue(
      daemon,
      async () => {
        const sent = unwrap(
          await daemon.host.sendMessage({
            seat: turn.seat,
            text: turn.words,
            delivery: "terminal",
            verbatim: true,
          }),
        );
        const row = await awaitDelivery(daemon, sent.messageId, { states: ENDED_STATES });
        if (TAKEN_STATES.includes(row.state)) {
          return row.state;
        }
        if (row.state === "failed" && isUnaskedRefusal(row.failureReason)) {
          lastRefusal = row.failureReason;
          return;
        }
        throw new Error(
          `the turn to ${turn.seat} ended ${row.state}, not taken: ${row.failureReason ?? "no failure reason given"}`,
        );
      },
      { what: `the turn to ${turn.seat} taken by its launcher` },
    );
  } catch (error) {
    // A wait that ran out names the last refusal it was given; any other end of it is thrown as it came.
    if (lastRefusal !== undefined && error instanceof Error) {
      throw new Error(`${error.message}; the last refusal was: ${lastRefusal}`, { cause: error });
    }
    throw error;
  }
}

export { turnTo };
