import { signalNumbersOf } from "@seatd/host/signal-numbers";

/** Linux's numbers on every host: a macOS daemon sends the same ones on the wire. */
const LINUX_SIGNAL_NUMBERS = signalNumbersOf("linux");

/** The highest signal number Linux has: `SIGRTMAX` is 64. */
const MAX_SIGNAL_NUMBER = 64;

/**
 * A signal with no name, a real-time one, reaches the seat as `SIG<n>`, the spelling the launcher
 * gives Bun's bare number (`adapters/bun-terminal/seat-launcher.adapter.ts`).
 */
const NUMBERED_SIGNAL = /^SIG(?<number>[1-9][0-9]?)$/u;

/**
 * The wire number of the signal a seat died from, which may be any the kernel has and not only one the `signal` verb
 * sends. 0 means no signal, or a name no Linux signal has.
 */
export function signalNumberOf(signal: string | undefined): number {
  if (signal === undefined) {
    return 0;
  }
  const named = LINUX_SIGNAL_NUMBERS.get(signal);
  if (named !== undefined) {
    return named;
  }
  const number = Number(NUMBERED_SIGNAL.exec(signal)?.groups?.number ?? 0);
  if (number <= MAX_SIGNAL_NUMBER) {
    return number;
  }
  return 0;
}
