import type { SeatSignal } from "./seat.types.ts";

/** A Linux signal's name with its number (`signal(7)`, x86-64 and arm64). */
interface LinuxSignal {
  readonly name: string;
  readonly number: number;
}

/**
 * Every Linux signal name a process can die from. The verb `signal` accepts only `SEAT_SIGNALS`, but a
 * seat dies from whatever the kernel sent it, a SIGSEGV or a SIGABRT as much as a SIGKILL, and the
 * wire reports that number.
 */
const LINUX_SIGNALS: readonly LinuxSignal[] = [
  { name: "SIGHUP", number: 1 },
  { name: "SIGINT", number: 2 },
  { name: "SIGQUIT", number: 3 },
  { name: "SIGILL", number: 4 },
  { name: "SIGTRAP", number: 5 },
  { name: "SIGABRT", number: 6 },
  { name: "SIGIOT", number: 6 },
  { name: "SIGBUS", number: 7 },
  { name: "SIGFPE", number: 8 },
  { name: "SIGKILL", number: 9 },
  { name: "SIGUSR1", number: 10 },
  { name: "SIGSEGV", number: 11 },
  { name: "SIGUSR2", number: 12 },
  { name: "SIGPIPE", number: 13 },
  { name: "SIGALRM", number: 14 },
  { name: "SIGTERM", number: 15 },
  { name: "SIGSTKFLT", number: 16 },
  { name: "SIGCHLD", number: 17 },
  { name: "SIGCLD", number: 17 },
  { name: "SIGCONT", number: 18 },
  { name: "SIGSTOP", number: 19 },
  { name: "SIGTSTP", number: 20 },
  { name: "SIGTTIN", number: 21 },
  { name: "SIGTTOU", number: 22 },
  { name: "SIGURG", number: 23 },
  { name: "SIGXCPU", number: 24 },
  { name: "SIGXFSZ", number: 25 },
  { name: "SIGVTALRM", number: 26 },
  { name: "SIGPROF", number: 27 },
  { name: "SIGWINCH", number: 28 },
  { name: "SIGIO", number: 29 },
  { name: "SIGPOLL", number: 29 },
  { name: "SIGPWR", number: 30 },
  { name: "SIGSYS", number: 31 },
  { name: "SIGUNUSED", number: 31 },
];

const LINUX_SIGNAL_NUMBERS: ReadonlyMap<string, number> = new Map(
  LINUX_SIGNALS.map((signal): [string, number] => [signal.name, signal.number]),
);

/** The highest signal number Linux has: `SIGRTMAX` is 64. */
const MAX_SIGNAL_NUMBER = 64;

/**
 * A signal with no name, a real-time one, reaches the seat as `SIG<n>`, the spelling the launcher
 * gives Bun's bare number (`adapters/bun-terminal/seat-launcher.adapter.ts`).
 */
const NUMBERED_SIGNAL = /^SIG(?<number>[1-9][0-9]?)$/u;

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

/** The number the kernel gives a signal by its name, or `SIG<n>` for a real-time one. 0 for a name no Linux signal has. */
function linuxSignalNumberOf(signal: string): number {
  const named = LINUX_SIGNAL_NUMBERS.get(signal);
  if (named !== undefined) {
    return named;
  }
  const numbered = NUMBERED_SIGNAL.exec(signal)?.groups?.number;
  if (numbered === undefined) {
    return 0;
  }
  const number = Number(numbered);
  if (number <= MAX_SIGNAL_NUMBER) {
    return number;
  }
  return 0;
}

/** Whether a `sig` is one of the eleven the `signal` verb may send. */
function isSeatSignal(value: string): value is SeatSignal {
  return SEAT_SIGNALS.includes(value);
}

/**
 * The wire number of the signal a seat died from, as the legacy carried node-pty's number through
 * (`pty/Lifecycle.kt:733`). 0 means no signal, or a name no Linux signal has. The port owns the table.
 */
function signalNumberOf(signal: string | undefined): number {
  if (signal === undefined) {
    return 0;
  }
  return linuxSignalNumberOf(signal);
}

export { isSeatSignal, SEAT_SIGNALS, signalNumberOf };
