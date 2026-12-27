/** How long quiesce waits for in-flight work before it gives up waiting (`server/Dispatch.kt:93-99`). */
export const QUIESCE_DEADLINE_MS = 5000;

/** How long a graceful shutdown may take before the daemon exits anyway (`Main.kt:86`). */
export const SHUTDOWN_DEADLINE_MS = 15_000;

/**
 * What a daemon exits with when it refuses its root at start because something that is not its own sits at the
 * root's socket, which it never removes: a program that answers there, a socket another user owns, or a file that is
 * not a socket (#157). Starting it again cannot help until a person acts, so seatd.service names this code in
 * RestartPreventExitStatus and systemd does not start it again every 2 s. sysexits' EX_CANTCREAT: the daemon cannot
 * create its socket. launchd starts a KeepAlive job again after any code but 0, so a daemon launchd runs exits 0
 * instead (daemon-root.ts, `refusedExitOf`).
 */
export const ROOT_REFUSED_EXIT = 73;

/** The startup steps that run alongside the main chain, carried until `ready` (`Main.kt:1340-1371`). */
export interface StartupProgress {
  readonly hasScannedForeignScopes: boolean;
  readonly hasWrittenHostToken: boolean;
}

export type DaemonState =
  | { readonly kind: "booting" }
  /** The lease is being taken, then the socket bound. */
  | { readonly kind: "leased"; readonly startup: StartupProgress }
  /** The socket is bound. Recovery is running. */
  | { readonly kind: "bound"; readonly startup: StartupProgress }
  /** Recovery is done. The host token and the foreign scope scan finish the start. */
  | { readonly kind: "recovered"; readonly startup: StartupProgress }
  | { readonly kind: "ready" }
  /** Refusing every verb but the ones already in flight. Only a restart leaves it. */
  | { readonly kind: "quiesced" }
  | { readonly kind: "draining" }
  | { readonly kind: "finalizing" }
  | { readonly kind: "stopped"; readonly exitCode: 0 | 1 }
  | { readonly kind: "crashed" };

export type DaemonLifecycleEvent =
  | { readonly kind: "configLoaded" }
  /** A squatter, a live peer or a foreign owner holds the lease (`server/SocketServer.kt:1821-1833`). */
  | { readonly kind: "leaseRefused"; readonly reason: string }
  | { readonly kind: "listening" }
  | { readonly kind: "foreignScopesScanned" }
  | { readonly kind: "recoveryDone"; readonly recoveredEpisodes: number }
  | { readonly kind: "hostTokenWritten" }
  | { readonly kind: "quiesceRequested" }
  | { readonly kind: "shutdownSignal"; readonly signal: "SIGTERM" | "SIGINT" }
  /** `SeatFleet.drain` returned, with the number of seats it left unsettled. */
  | { readonly kind: "drained"; readonly unsettled: number }
  /** The graceful shutdown steps finished without throwing. */
  | { readonly kind: "finalized" }
  | { readonly kind: "forceDeadline" }
  | { readonly kind: "uncaughtError"; readonly message: string }
  | { readonly kind: "heartbeatFailed"; readonly reason: string };

export type DaemonEffect =
  /** List prior generations' seat scopes, so capacity counts them. Outcome: `foreignScopesScanned`. */
  | { readonly kind: "scanForeignScopes" }
  /**
   * Take the abstract-socket lease; once it is held, unlink a stale socket file and listen. Outcome:
   * `leaseRefused` or `listening`. One effect, because the unlink must never run without the lease
   * (`server/SocketServer.kt:1782-1833`).
   */
  | { readonly kind: "takeLease" }
  /**
   * Read the previous run, stamp every open episode `faultTruncated` unless it ended gracefully, then
   * record this run's start. Outcome: `recoveryDone` (`Main.kt:195-238`).
   */
  | { readonly kind: "recover" }
  /** Outcome: `hostTokenWritten`. */
  | { readonly kind: "writeHostToken" }
  /** `READY=1`. */
  | { readonly kind: "notifyReady" }
  /**
   * In the background, resume each seat the previous run's graceful drain stopped, in its own session
   * (docs/cli-reference.md section 2.5). Nothing after a run that did not end gracefully, or with no run
   * before this one.
   */
  | { readonly kind: "resumeDrainedSeats" }
  | { readonly kind: "startHeartbeat" }
  | { readonly kind: "stopHeartbeat" }
  /** Tells the service manager the stop it sees is a shutdown (docs/architecture.md, the host service). */
  | { readonly kind: "notifyStopping" }
  /** Refuse every new verb (`server/Dispatch.kt:1652-1660`). */
  | { readonly kind: "refuseVerbs" }
  | { readonly kind: "awaitInFlight"; readonly deadlineMs: number }
  /** Refuse new spawns, so no seat starts after the drain began (`server/Dispatch.kt:488-500`). */
  | { readonly kind: "closeAdmission" }
  /** Outcome, unless the drain finishes first: `forceDeadline`. */
  | { readonly kind: "armForceDeadline"; readonly deadlineMs: number }
  /** Stamp every seat that is not settled, stop every scope, and wait. Outcome: `drained`. */
  | { readonly kind: "drainSeats"; readonly deadlineMs: number }
  /** Record this run's graceful end, so the next start recovers nothing. Written only when every seat settled. */
  | { readonly kind: "markGraceful" }
  | { readonly kind: "closeServer" }
  | { readonly kind: "releaseLease" }
  /** Stamp every live seat, without waiting for anything (`Main.kt:1236-1248`). */
  | { readonly kind: "stampLiveSeats"; readonly reason: "faultTruncated" }
  | { readonly kind: "killAllSeats" }
  | { readonly kind: "exit"; readonly code: 0 | 1 }
  | {
      readonly kind: "rejected";
      readonly event: DaemonLifecycleEvent["kind"];
      readonly state: DaemonState["kind"];
    };

export interface DaemonTransition {
  readonly state: DaemonState;
  readonly effects: readonly DaemonEffect[];
}

/** The verbs the server is answering, by name: how many run now, and how many have entered since it started. */
export interface VerbsInFlight {
  readonly running: Readonly<Record<string, number>>;
  readonly entered: Readonly<Record<string, number>>;
}
