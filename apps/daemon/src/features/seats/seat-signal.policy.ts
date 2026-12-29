import type { SeatSignal } from "./seat.types.ts";

/** The signals the `signal` verb may send, by name. */
const SEAT_SIGNALS: readonly string[] = Object.freeze([
  "SIGHUP",
  "SIGINT",
  "SIGQUIT",
  "SIGTERM",
  "SIGKILL",
  "SIGUSR1",
  "SIGUSR2",
  "SIGCONT",
  "SIGSTOP",
  "SIGTSTP",
  "SIGWINCH",
]);

/** Whether a `sig` is one of the eleven the `signal` verb may send. */
export function isSeatSignal(value: string): value is SeatSignal {
  return SEAT_SIGNALS.includes(value);
}
