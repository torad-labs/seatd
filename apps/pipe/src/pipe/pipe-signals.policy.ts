/** The signals that would end the launcher, which the program is sent in its place (docs/architecture.md). */
const FORWARDED_SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP", "SIGQUIT"] as const;

const SIGKILL_NUMBER = 9;
const SIGNAL_EXIT_BASE = 128;
/** How Bun reports a signal it has no name for, such as macOS's SIGEMT or a real-time signal: by its number. */
const BARE_NUMBER = /^[1-9]\d{0,2}$/u;

/** A signal's number on the host whose table `signals` is, or undefined for one it does not name. */
function signalNumberOf(signals: ReadonlyMap<string, number>, name: string): number | undefined {
  return signals.get(name);
}

/**
 * The exit status a shell gives a program a signal ended: 128 and the signal's number on the host whose table
 * `signals` is (`@seatd/host/signal-numbers`), or the number itself where the runtime reported one. A name neither
 * gives, which no signal has, reads as SIGKILL's, the one end every program can meet.
 */
function signalExitOf(signals: ReadonlyMap<string, number>, name: string | undefined): number {
  const given = name ?? "";
  let number = signals.get(given) ?? SIGKILL_NUMBER;
  if (BARE_NUMBER.test(given)) {
    number = Number(given);
  }
  return SIGNAL_EXIT_BASE + number;
}

export { FORWARDED_SIGNALS, signalExitOf, signalNumberOf };
