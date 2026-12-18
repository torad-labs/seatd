import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { LEADER_SIGNALS, type LeaderSignal } from "@seatd/protocol/verb-signal-leader";
import { type CommandTokens, operandAt } from "./command-tokens.policy.ts";

const SIGNAL_PREFIX = "SIG";

/** The signal a name stands for, with or without its `SIG`, in any case; none for a number or any name not offered. */
function leaderSignalNamed(text: string): LeaderSignal | undefined {
  let full = text.toUpperCase();
  if (!full.startsWith(SIGNAL_PREFIX)) {
    full = `${SIGNAL_PREFIX}${full}`;
  }
  return LEADER_SIGNALS.find((signal) => signal === full);
}

/** `signal <seat> <name>`: one signal, by name, to the seat's leader. */
export interface SignalCommand {
  readonly name: "signal";
  readonly seat: string;
  readonly signal: LeaderSignal;
}

export function buildSignal(tokens: CommandTokens): Result<SignalCommand, string> {
  const signal = leaderSignalNamed(operandAt(tokens, 1));
  if (signal === undefined) {
    const offered = LEADER_SIGNALS.map((offer) => offer.slice(SIGNAL_PREFIX.length)).join(", ");
    return err(`the signal must be named, as one of ${offered}`);
  }
  return ok({ name: "signal", seat: operandAt(tokens, 0), signal });
}
