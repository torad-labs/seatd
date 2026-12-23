import { FORWARDED_SIGNALS } from "./pipe-signals.policy.ts";

/* This process's own stops: the signals that would end it, as the escape and every launch hold and hand them on. */

/** The listener count at which the stop guard below is the only one holding a signal, and so must act on it. */
const SOLE_LISTENER_COUNT = 1;
let isGuarded = false;

/**
 * Leaves this process's stops held by one guard, however often it is called: two guards would each see another
 * listener and neither would ever act. The guard ends the process with the signal's own exit, but only while it is
 * the signal's sole listener; the moment anything else handles a stop (the program's forwarding, once it is
 * installed) the guard yields to it, and if that handler later comes off, the guard is sole again and a stop in that
 * hand-over is held, never dropped. A stop is heard once the turn it came in is over, so one that comes as a program
 * is started goes to the forwarding installed in that turn. The guard exits rather than letting the signal land,
 * because a service's main process ended by a signal is not what `systemd-run --wait` reports: it answers 0 for some
 * signals and 255 for others, where a run in place would have ended 128 and the signal's number.
 */
function guardStops(signalExit: (signal: string) => number): void {
  if (isGuarded) {
    return;
  }
  isGuarded = true;
  for (const signal of FORWARDED_SIGNALS) {
    process.on(signal, (): void => {
      if (process.listenerCount(signal) === SOLE_LISTENER_COUNT) {
        process.exit(signalExit(signal));
      }
    });
  }
}

/**
 * Puts each signal that would end this process into `forward`'s hands instead of letting it land, and answers
 * with the call that gives them back.
 */
function forwardSignals(forward: (signal: string) => void): () => void {
  const handlers: { signal: string; handler(): void }[] = [];
  for (const signal of FORWARDED_SIGNALS) {
    const handler = (): void => {
      forward(signal);
    };
    process.on(signal, handler);
    handlers.push({ signal, handler });
  }
  return (): void => {
    for (const { signal, handler } of handlers) {
      process.off(signal, handler);
    }
  };
}

export { forwardSignals, guardStops };
