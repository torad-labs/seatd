import { awaitDelivery, awaitValue } from "./_awaits.ts";
import { type BootedDaemon, unwrap } from "./_harness.ts";

/*
 * A person's turn to a pipe seat after a restart, shared by the restart e2e tests. A daemon that has just started
 * has not heard its launcher ask for input yet, and a launcher that is slow in real time can miss the daemon's windows
 * while the test moves the manual clock on. Each of those refusals leaves the turn unwritten (seat-pipe-input.service.ts:
 * `offer` refuses before any line is pending, and the take window ends only a line never handed over, since
 * `handOver` replaces its timer with the write window), and the daemon never sends a refused row again. So the turn is
 * sent again, until a real-time deadline; anything else that fails the turn ends the test with the delivery row's own
 * reason.
 *
 * The refusals are told apart by the words of their reasons, which goes against the product's own rule that a caller
 * reads the name of a failure and never its words (delivery.policy.ts, `failureKindOf`). A failure kind for the
 * refusals of a launcher that was not asking would let this match on a name; until the product has one, the words are
 * the only handle.
 */

/** What the daemon says when a launcher has not asked it for input: never, not for its window, or not in time to take the line. */
const UNASKED_REFUSALS: readonly string[] = [
  "has never asked for input",
  "has not asked for input in",
  "did not ask for input within",
];
const TAKEN_STATES: readonly string[] = ["actuated", "confirmed"];
const ENDED_STATES: readonly string[] = [...TAKEN_STATES, "unverifiable", "failed"];
/** How long, in real time, a turn is sent again before the test ends with the last refusal; far under a test's own limit. */
const TURN_DEADLINE_MS = 20_000;

interface Turn {
  readonly seat: string;
  readonly words: string;
}

/** Whether a failed turn's reason is a launcher that was not asking, a refusal that wrote nothing. */
function isUnaskedRefusal(reason: string | undefined): boolean {
  return reason !== undefined && UNASKED_REFUSALS.some((refusal) => reason.includes(refusal));
}

/**
 * Sends his words as a person's own turn to the seat, and again while its launcher is not asking, until its launcher
 * takes the turn or `TURN_DEADLINE_MS` of real time has passed. Answers the delivery's state, `actuated` or
 * `confirmed`. Any other end of the delivery throws with its state and failure reason, and a deadline that passes
 * throws with the last refusal, so a real failure names itself before the test's own timeout.
 */
function turnTo(daemon: Pick<BootedDaemon, "root" | "host">, turn: Turn): Promise<string> {
  const startedAt = performance.now();
  let lastRefusal = "none";
  return awaitValue(
    daemon,
    async () => {
      if (performance.now() - startedAt > TURN_DEADLINE_MS) {
        throw new Error(
          `the turn to ${turn.seat} was not taken by its launcher in ${TURN_DEADLINE_MS} ms; the last refusal was: ${lastRefusal}`,
        );
      }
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
        lastRefusal = row.failureReason ?? lastRefusal;
        return;
      }
      throw new Error(
        `the turn to ${turn.seat} ended ${row.state}, not taken: ${row.failureReason ?? "no failure reason given"}`,
      );
    },
    { what: `the turn to ${turn.seat} taken by its launcher` },
  );
}

export { TURN_DEADLINE_MS, turnTo };
