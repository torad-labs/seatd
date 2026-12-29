import { signalNumbersOf } from "@seatd/host/signal-numbers";
import { messageOf } from "@seatd/protocol/thrown-error";
import { signalExitOf } from "../pipe/pipe-signals.policy.ts";

/*
 * How termination signals end a `seatd-pipe --agy` process (`acp-process.adapter.ts`), and what a forced end, or a
 * crash, withdraws at once.
 */

const SHUTDOWN_SIGNALS = ["SIGTERM", "SIGHUP", "SIGINT"] as const;

/** These signals have the same numbers on both of the hosts seatd runs on. */
const SIGNAL_NUMBERS = signalNumbersOf("linux");

/**
 * What a forced end must withdraw at once, registered as each part comes to exist during startup and the session:
 * the record, the peer socket and key, the hooks' groups and env files. A part not made yet is simply not there.
 */
function createForcedCleanup(): AcpShutdownSignals["cleanup"] {
  const steps: (() => void)[] = [];
  return {
    add: (withdraw: () => void): void => {
      steps.push(withdraw);
    },
    runSync: (): void => {
      for (const withdraw of steps.splice(0)) {
        try {
          withdraw();
        } catch (error: unknown) {
          // One part that cannot be withdrawn never keeps the others.
          process.stderr.write(`seatd-pipe: forced cleanup step failed: ${messageOf(error)}\n`);
        }
      }
    },
  };
}

/** How termination signals end the session. */
interface AcpShutdownSignals {
  readonly requested: Promise<void>;
  readonly cleanup: { add(withdraw: () => void): void; runSync(): void };
  /** Bounds an end that no signal asked for: after `ms` the process ends at once, as it does past a signal's bound. */
  endWithin(ms: number): void;
  dispose(): void;
}

/**
 * Installed before any startup step can wait, so a signal is answered however far the bridge got. The first
 * termination signal asks for shutdown. A second one, or the bound on shutdown a launcher's kill sets (`boundMs` from
 * the first signal), ends the process at once: what `cleanup` holds is withdrawn synchronously (the record, socket and
 * key, every hook group and env file) and the process exits with the signal's status, whatever it was waiting on, a
 * stalled read of a startup file or a transcript write included.
 */
function acpShutdownSignals(boundMs: number | undefined): AcpShutdownSignals {
  const shutdown = Promise.withResolvers<void>();
  const cleanup = createForcedCleanup();
  let isRequested = false;
  let status = 0;
  const endAtOnce = (): void => {
    cleanup.runSync();
    process.exit(status);
  };
  const onSignal = (signal: string): void => {
    status = signalExitOf(SIGNAL_NUMBERS, signal);
    if (isRequested) {
      endAtOnce();
      return;
    }
    isRequested = true;
    shutdown.resolve();
    if (boundMs !== undefined) {
      // Unref'd, so a shutdown that ends sooner is never held for it.
      setTimeout(endAtOnce, boundMs).unref();
    }
  };
  for (const signal of SHUTDOWN_SIGNALS) {
    process.on(signal, onSignal);
  }
  // An error nobody caught ends the process too, past every `finally`.
  process.on("exit", cleanup.runSync);
  return {
    requested: shutdown.promise,
    cleanup,
    endWithin: (ms: number): void => {
      // Unref'd, so an end that comes sooner is never held for it.
      setTimeout(endAtOnce, ms).unref();
    },
    dispose: (): void => {
      for (const signal of SHUTDOWN_SIGNALS) {
        process.off(signal, onSignal);
      }
      process.off("exit", cleanup.runSync);
    },
  };
}

export type { AcpShutdownSignals };
export { acpShutdownSignals };
