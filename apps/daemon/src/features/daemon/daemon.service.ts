import type { HostService } from "@seatd/host/host-service.port";
import type { SocketLease } from "@seatd/host/socket-lease.port";
import type { AbsolutePath } from "#kernel/absolute-path.ts";
import type { Clock } from "#kernel/clock.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { DaemonEffect, DaemonLifecycleEvent, DaemonState, DaemonTransition } from "./daemon.types.ts";
import type { DaemonCore } from "./daemon-core.types.ts";
import { createDaemonEffects, type InFlightGate } from "./daemon-effects.service.ts";
import { transitionDaemon } from "./daemon-lifecycle.machine.ts";
import type { DaemonRunRepository } from "./daemon-run.repository.ts";
import type { DaemonServer } from "./daemon-server.port.ts";
import type { EmergencyStop } from "./emergency-stop.port.ts";
import type { ForceDeadline } from "./force-deadline.service.ts";
import type { ForeignScopes } from "./foreign-scopes.port.ts";
import type { HostTokenWriter } from "./host-token.port.ts";
import type { SeatFleet } from "./seat-fleet.port.ts";
import type { ShutdownSignals } from "./shutdown-signals.port.ts";
import type { UserManager } from "./user-manager.port.ts";

function messageOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

interface Machine {
  state: DaemonState;
}

/**
 * The lifecycle machine and its state. `dispatch` feeds it an event and hands the transition's effects
 * to `runEffects` after the current synchronous work, so they run after the dispatch that produced
 * them returns.
 */
function createDaemonCore(
  deps: Pick<DaemonServiceDeps, "clock" | "logger">,
  runEffects: (effects: readonly DaemonEffect[]) => Promise<void>,
): DaemonCore {
  const { clock, logger } = deps;
  const machine: Machine = { state: { kind: "booting" } };

  function dispatch(event: DaemonLifecycleEvent): DaemonTransition {
    const transition = transitionDaemon(machine.state, event);
    const { state: next, effects } = transition;
    machine.state = next;
    if (effects.length > 0) {
      clock.defer(() => inBackground(runEffects(effects)));
    }
    return transition;
  }

  /**
   * A bug or broken infrastructure in any effect crashes the daemon, as an uncaught error does. The
   * log line carries the error itself, so its stack and cause reach the log.
   */
  function crash(error: unknown): void {
    logger.error("daemon effect failed", { error, state: machine.state.kind });
    dispatch({ kind: "uncaughtError", message: messageOf(error) });
  }

  function inBackground(work: Promise<void>): void {
    work.catch(crash);
  }

  function state(): DaemonState {
    return machine.state;
  }

  return { state, dispatch, crash, inBackground };
}

interface QuiesceWait extends InFlightGate {
  /** Starts waiting. The promise resolves when the in-flight work settles or the deadline passes. */
  begin(): Promise<QuiesceOutcome>;
}

function createQuiesceWait(deps: Pick<DaemonServiceDeps, "clock" | "server">, core: DaemonCore): QuiesceWait {
  let pending: ((outcome: QuiesceOutcome) => void) | undefined;

  function begin(): Promise<QuiesceOutcome> {
    return new Promise<QuiesceOutcome>((resolve) => {
      pending = resolve;
    });
  }

  function awaitInFlight(deadlineMs: number): void {
    let isAnswered = false;
    const answer = (outcome: QuiesceOutcome): void => {
      if (isAnswered) {
        return;
      }
      isAnswered = true;
      deps.clock.clearTimer(deadline);
      const resolve = pending;
      pending = undefined;
      resolve?.(outcome);
    };
    const deadline = deps.clock.setTimer(deadlineMs, () => answer({ isForced: true }));
    core.inBackground(deps.server.inFlightSettled().then(() => answer({ isForced: false })));
  }

  return { begin, awaitInFlight };
}

function listenForShutdown(deps: Pick<DaemonServiceDeps, "signals" | "logger">, core: DaemonCore): void {
  const { signals, logger } = deps;
  signals.onShutdown((signal) => {
    logger.info("shutdown signal", { signal });
    core.dispatch({ kind: "shutdownSignal", signal });
  });
  signals.onFatal((error) => {
    logger.error("uncaught error", { error, state: core.state().kind });
    core.dispatch({ kind: "uncaughtError", message: messageOf(error) });
  });
}

export interface DaemonServiceConfig {
  readonly socketPath: AbsolutePath;
  /** This process's pid, recorded with the run. */
  readonly pid: number;
  /** Kernel boot identity distinguishes a host reboot from a daemon or holder restart. */
  readonly bootId?: string | undefined;
}

export interface DaemonServiceDeps {
  onReady?(): void;
  readonly lease: SocketLease;
  readonly server: DaemonServer;
  readonly runs: DaemonRunRepository;
  readonly fleet: SeatFleet;
  /** Asked at the stop whether it is the user manager's, which stops the terminal holder too. */
  readonly userManager: UserManager;
  readonly foreignScopes: ForeignScopes;
  readonly emergency: EmergencyStop;
  readonly hostToken: HostTokenWriter;
  readonly notifier: HostService;
  readonly signals: ShutdownSignals;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly config: DaemonServiceConfig;
}

export type DaemonExitCode = 0 | 1;

/** `forced`: in-flight work had not settled when the quiesce deadline passed (`server/Dispatch.kt:1360-1374`). */
export interface QuiesceOutcome {
  readonly isForced: boolean;
}

/** The daemon was not serving: still starting, already quiesced, or shutting down. */
export interface QuiesceRefused {
  readonly state: DaemonState["kind"];
}

export interface DaemonService {
  /** Starts the daemon. Resolves with the exit code once the lifecycle exits; the caller ends the process. */
  run(): Promise<DaemonExitCode>;
  /** Refuses every other verb and waits for in-flight ones, up to the quiesce deadline. */
  quiesce(): Promise<Result<QuiesceOutcome, QuiesceRefused>>;
  state(): DaemonState;
  /**
   * The one force deadline, armed at the drain or, with no drain, at the exit, and left armed through what follows
   * the run. `passed` settles when it passes.
   */
  readonly deadline: ForceDeadline;
}

/**
 * Runs the daemon lifecycle machine (06-state-machines.md, section 2) and carries out its effects
 * through the ports. The machine decides; this executes. Each transition's effects run in the order
 * the machine gave them, after the dispatch that produced them returns. An effect whose result is an
 * event starts its work and feeds the event back when the work ends. Effect lists do not wait for one
 * another, so neither a slow drain nor a server that never closes holds up the force deadline.
 * Nothing runs after the exit.
 */
export function createDaemonService(deps: DaemonServiceDeps): DaemonService {
  const core = createDaemonCore(deps, (effects) => runner.run(effects));
  const quiesceWait = createQuiesceWait(deps, core);
  const runner = createDaemonEffects({ ...deps, inFlight: quiesceWait }, core);
  let isRunning = false;

  function run(): Promise<DaemonExitCode> {
    if (!isRunning) {
      isRunning = true;
      listenForShutdown(deps, core);
      core.dispatch({ kind: "configLoaded" });
    }
    return runner.exited;
  }

  function quiesce(): Promise<Result<QuiesceOutcome, QuiesceRefused>> {
    const askedIn = core.state().kind;
    const transition = core.dispatch({ kind: "quiesceRequested" });
    if (transition.effects.some((effect) => effect.kind === "rejected")) {
      return Promise.resolve(err({ state: askedIn }));
    }
    // The effects run after this synchronous call returns, so the answer has its listener in time.
    return quiesceWait.begin().then((outcome) => ok(outcome));
  }

  function state(): DaemonState {
    return core.state();
  }

  return { run, quiesce, state, deadline: runner.force };
}
