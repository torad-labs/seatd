import { type KillAnswer, killAnswerOf } from "../kill-answers.ts";
import type { ProcessFacts } from "../process-facts.port.ts";
import { processSignalsOver } from "../process-signal-rules.ts";
import type { ProcessSignals } from "../process-signals.port.ts";

/*
 * The one place seatd calls kill(2) by number (process-signals.port.ts), on Linux and macOS alike, whose kill(2) is
 * the same call with the same answers. Each answer is read in kill-answers.ts, and what the answers make of a process
 * or a group in process-signal-rules.ts. A thrown error that is not the system's refusal (Bun refuses a pid `pid_t`
 * cannot hold, or a signal name it does not know, before any call) is a defect of the caller's and is thrown on: the
 * rules check every pid is one first.
 */

/** The system's code on a refused call, or nothing when the error is not the system's. */
function systemCodeOf(error: unknown): string | undefined {
  if (error instanceof Error && "code" in error && typeof error.code === "string" && "errno" in error) {
    return error.code;
  }
  return undefined;
}

/** Asks kill(2) to send `signal` to `target`, a pid or a negated group, and answers what it said. */
function killAnswer(target: number, signal: string | 0): KillAnswer {
  try {
    process.kill(target, signal);
    return "taken";
  } catch (error: unknown) {
    const code = systemCodeOf(error);
    if (code === undefined) {
      throw error;
    }
    return killAnswerOf(code);
  }
}

/** Presence and signals over kill(2) and the host's facts, which name each life of a pid by its start. */
export function createProcessSignals(deps: {
  readonly facts: Pick<ProcessFacts, "fact" | "identity" | "inGroup" | "isExitedUnreaped">;
}): ProcessSignals {
  return processSignalsOver({ kill: killAnswer, facts: deps.facts });
}
