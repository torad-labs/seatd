import {
  type DaemonEffect,
  type DaemonLifecycleEvent,
  type DaemonState,
  type DaemonTransition,
  QUIESCE_DEADLINE_MS,
  SHUTDOWN_DEADLINE_MS,
  type StartupProgress,
} from "./daemon.types.ts";

type StateOf<K extends DaemonState["kind"]> = Extract<DaemonState, { readonly kind: K }>;

const NOTHING_STARTED: StartupProgress = { hasScannedForeignScopes: false, hasWrittenHostToken: false };

function rejected(state: DaemonState, event: DaemonLifecycleEvent): DaemonTransition {
  return { state, effects: [{ kind: "rejected", event: event.kind, state: state.kind }] };
}

function stop(code: 0 | 1, effects: readonly DaemonEffect[]): DaemonTransition {
  return { state: { kind: "stopped", exitCode: code }, effects: [...effects, { kind: "exit", code }] };
}

/** The heartbeat stops first, so the service manager never hears a dying daemon called healthy (`Main.kt:97-120`). */
function beginDrain(): DaemonTransition {
  return {
    state: { kind: "draining" },
    effects: [
      { kind: "stopHeartbeat" },
      { kind: "notifyStopping" },
      { kind: "closeAdmission" },
      { kind: "armForceDeadline", deadlineMs: SHUTDOWN_DEADLINE_MS },
      { kind: "drainSeats", deadlineMs: SHUTDOWN_DEADLINE_MS },
    ],
  };
}

/**
 * READY=1 goes out only once the host token is written and the foreign scan settled (`Main.kt:1351-1371`).
 * The seats a graceful drain stopped resume once the daemon serves, behind the readiness, so their starts
 * never hold up the start's own deadline.
 */
function advanceStartup(state: StateOf<"recovered">, startup: StartupProgress): DaemonTransition {
  if (startup.hasScannedForeignScopes && startup.hasWrittenHostToken) {
    return {
      state: { kind: "ready" },
      effects: [{ kind: "notifyReady" }, { kind: "startHeartbeat" }, { kind: "resumeDrainedSeats" }],
    };
  }
  return { state: { ...state, startup }, effects: [] };
}

/**
 * The startup chain. The foreign scope scan runs beside it from the lease on, so its result may
 * arrive in any startup state. A signal before recovery leaves nothing to drain or mark.
 */
function fromStartup(
  state: StateOf<"leased" | "bound" | "recovered">,
  event: DaemonLifecycleEvent,
): DaemonTransition {
  if (event.kind === "foreignScopesScanned" && !state.startup.hasScannedForeignScopes) {
    const startup = { ...state.startup, hasScannedForeignScopes: true };
    if (state.kind === "recovered") {
      return advanceStartup(state, startup);
    }
    return { state: { ...state, startup }, effects: [] };
  }
  if (event.kind === "shutdownSignal") {
    if (state.kind === "recovered") {
      return beginDrain();
    }
    return stop(0, []);
  }
  if (state.kind === "leased" && event.kind === "leaseRefused") {
    return stop(1, []);
  }
  if (state.kind === "leased" && event.kind === "listening") {
    return { state: { kind: "bound", startup: state.startup }, effects: [{ kind: "recover" }] };
  }
  if (state.kind === "bound" && event.kind === "recoveryDone") {
    return { state: { kind: "recovered", startup: state.startup }, effects: [{ kind: "writeHostToken" }] };
  }
  if (state.kind === "recovered" && event.kind === "hostTokenWritten" && !state.startup.hasWrittenHostToken) {
    return advanceStartup(state, { ...state.startup, hasWrittenHostToken: true });
  }
  return rejected(state, event);
}

function fromBooting(state: StateOf<"booting">, event: DaemonLifecycleEvent): DaemonTransition {
  switch (event.kind) {
    case "configLoaded":
      return {
        state: { kind: "leased", startup: NOTHING_STARTED },
        effects: [{ kind: "scanForeignScopes" }, { kind: "takeLease" }],
      };
    case "shutdownSignal":
      return stop(0, []);
    default:
      return rejected(state, event);
  }
}

function fromServing(state: StateOf<"ready" | "quiesced">, event: DaemonLifecycleEvent): DaemonTransition {
  switch (event.kind) {
    case "quiesceRequested":
      if (state.kind === "ready") {
        return {
          state: { kind: "quiesced" },
          effects: [{ kind: "refuseVerbs" }, { kind: "awaitInFlight", deadlineMs: QUIESCE_DEADLINE_MS }],
        };
      }
      return rejected(state, event);
    case "shutdownSignal":
      return beginDrain();
    case "heartbeatFailed":
      // Stopping the beats lets the service manager's watchdog restart the daemon (`Main.kt:1205-1224`).
      return { state, effects: [{ kind: "stopHeartbeat" }] };
    default:
      return rejected(state, event);
  }
}

function finalizingEffects(unsettled: number): readonly DaemonEffect[] {
  if (unsettled > 0) {
    return [{ kind: "closeServer" }, { kind: "releaseLease" }];
  }
  return [{ kind: "markGraceful" }, { kind: "closeServer" }, { kind: "releaseLease" }];
}

function fromDraining(state: StateOf<"draining">, event: DaemonLifecycleEvent): DaemonTransition {
  switch (event.kind) {
    case "drained":
      // A seat the drain left unsettled (a stuck scope stop ends the wait before the deadline) is
      // recovered at the next start, so the run is not marked graceful.
      return { state: { kind: "finalizing" }, effects: finalizingEffects(event.unsettled) };
    case "forceDeadline":
      // No graceful mark: a seat the drain did not settle is recovered at the next start.
      return stop(0, []);
    default:
      return rejected(state, event);
  }
}

function fromFinalizing(state: StateOf<"finalizing">, event: DaemonLifecycleEvent): DaemonTransition {
  switch (event.kind) {
    case "finalized":
      return stop(0, []);
    case "forceDeadline":
      // The server close has not finished, but the graceful mark already succeeded, so exit 0
      // and let the OS release the lease. A client holding its socket cannot stall the exit.
      return stop(0, []);
    default:
      return rejected(state, event);
  }
}

function crash(): DaemonTransition {
  return {
    state: { kind: "crashed" },
    effects: [
      { kind: "stopHeartbeat" },
      { kind: "stampLiveSeats", reason: "faultTruncated" },
      { kind: "killAllSeats" },
      { kind: "exit", code: 1 },
    ],
  };
}

/**
 * The daemon lifecycle (06-state-machines.md, section 2). Pure and total: an event that does not
 * apply returns the same state and one `rejected` effect. The first uncaught error crashes the
 * daemon from any state that has not already stopped or crashed.
 */
export function transitionDaemon(state: DaemonState, event: DaemonLifecycleEvent): DaemonTransition {
  if (state.kind === "stopped" && event.kind === "forceDeadline") {
    // The force exit stays armed until the server has closed and the lease is released, so a client
    // holding its socket open cannot keep a stopped daemon alive (`Main.kt:116-145`).
    return { state, effects: [{ kind: "exit", code: state.exitCode }] };
  }
  if (state.kind === "stopped" || state.kind === "crashed") {
    return rejected(state, event);
  }
  if (event.kind === "uncaughtError") {
    return crash();
  }
  switch (state.kind) {
    case "booting":
      return fromBooting(state, event);
    case "leased":
    case "bound":
    case "recovered":
      return fromStartup(state, event);
    case "ready":
    case "quiesced":
      return fromServing(state, event);
    case "draining":
      return fromDraining(state, event);
    case "finalizing":
      return fromFinalizing(state, event);
    default: {
      const unreachable: never = state;
      throw new Error(`unreachable daemon state ${JSON.stringify(unreachable)}`);
    }
  }
}
