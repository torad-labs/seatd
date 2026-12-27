import type { AbsolutePath } from "#kernel/absolute-path.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import type { GridSize } from "#kernel/grid-size.ts";
import type { LabelMap } from "#kernel/label-map.ts";
import type { Principal } from "#kernel/principal.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { CapAmounts } from "#kernel/seat-caps.ts";
import type { SeatKind } from "#kernel/seat-classification.ts";
import type { SeatGroup } from "#kernel/seat-group.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { WorkLabel } from "#kernel/work-label.ts";
import type { IsolationIdentity } from "./seat-isolation.types.ts";
import type { ScopeStopLimits, ScopeStopProgress } from "./seat-scope-stop.types.ts";

/**
 * How an episode ended. The first stamp wins, so a later, vaguer stamp never overwrites an earlier
 * one (docs/architecture.md, `episodes.end_reason`).
 */
export type EpisodeEnd =
  | "natural"
  | "signaled"
  | "killed"
  | "spawnFailed"
  | "faultTruncated"
  | "daemonShutdown";

/** How a seat process ended. `signal` is the signal's name, such as `SIGKILL`, when one killed it. */
export interface SeatExit {
  readonly code: number | undefined;
  readonly signal: string | undefined;
}

/**
 * The exit of a seat whose end no one saw: its leader ended unheard, or its scope never stopped. It claims no code
 * and no signal, since a roster that showed a kill's would be saying what no process reported.
 */
export const UNOBSERVED_EXIT: SeatExit = { code: undefined, signal: undefined };

/**
 * The exit of a killed seat whose end no one saw but which is proven: its leader's life ended and a stop of its scope
 * answered, `stopped` or `gone`, so the scope holds nothing and no leader is left to make it again, as when its holder
 * was lost after the kill. It claims no code and no signal, as `UNOBSERVED_EXIT`, but it is not that one, so what the
 * seat held is released as after any exit.
 */
export const PROVEN_UNSEEN_EXIT: SeatExit = { code: undefined, signal: undefined };

/** The cause an episode is stamped `faultTruncated` with when its leader ended with no exit delivered. */
export const LEADER_VANISHED_CAUSE = "leader vanished without an observed process exit";

/**
 * An end an exit waits to write until its scope is proven empty, or until a kill's delivery is proved, with the cause
 * journaled beside it when it wins.
 */
export interface DeferredStamp {
  readonly reason: EpisodeEnd;
  readonly cause: string | undefined;
}

/**
 * The cause a seat's episode is stamped `faultTruncated` with when the terminal holder that held its
 * process ended, or never handed it over (docs/architecture.md section 6.4).
 */
export const HOLDER_ENDED_CAUSE = "the terminal holder ended";

/**
 * The cause a pipe seat's episode is stamped `faultTruncated` with at a planned stop that hands the seats to the
 * terminal holder: the holder never held its process, which runs on with its caller, and the next daemon opens a new
 * episode once the caller registers it again (docs/architecture.md section 4).
 */
export const PIPE_LEFT_RUNNING_CAUSE =
  "seatd stopped while the seat's caller held its process; a new episode opens when the caller registers it again";

/** Why an admitted spawn was refused before anything ran (`server/Dispatch.kt:637-652`). */
export type SpawnRefusal = "capacityExhausted" | "providerUntrusted";

export type SeatState =
  /** No record: the name is free. */
  | { readonly kind: "absent"; readonly seat: SeatName }
  /** The token is minted and the process is being launched. */
  | {
      readonly kind: "spawning";
      readonly seat: SeatName;
      readonly requestedAt: number;
      readonly scopeStops: ScopeStopLimits;
    }
  | {
      readonly kind: "live";
      readonly seat: SeatName;
      readonly pid: number;
      readonly scope: ScopeName | undefined;
      readonly spawnedAt: number;
      readonly scopeStops: ScopeStopLimits;
    }
  /**
   * A kill was issued. A seat with no scope is stopped as one whose scope is gone: its leader is what the stop ends. A
   * request to kill is not a kill that landed, so the episode is stamped only on proof: `isStamped` is whether it already
   * has its end, because a stop that ended the scope or the leader, a SIGKILL exit or a Stop by episode that was
   * delivered proved the kill, or because a hard cap truncated it. `isScopeStopConfirmed` is whether a stop answered
   * `stopped` or `gone`.
   */
  | (ScopeStopProgress & {
      readonly kind: "killing";
      readonly seat: SeatName;
      readonly pid: number;
      readonly scope: ScopeName | undefined;
      readonly isScopeStopConfirmed: boolean;
      readonly isStamped: boolean;
    })
  /**
   * The process is gone and its scope is being stopped, or for a killed seat with none, what its leader started.
   * `deferredStamp` is the stamp that waits for the scope to be
   * proven empty, or undefined when the episode was already stamped. `isKillUnconfirmed` marks a kill whose delivery no
   * stop has yet confirmed: a stop that ended the scope proves it landed, and the deferred stamp gives way to `killed`.
   * `pid` is the program a pipe seat's caller has started since, which the stop ends too; undefined for none.
   */
  | (ScopeStopProgress & {
      readonly kind: "exitedAwaitingScope";
      readonly seat: SeatName;
      readonly pid: number | undefined;
      readonly scope: ScopeName | undefined;
      readonly exit: SeatExit;
      readonly deferredStamp: DeferredStamp | undefined;
      readonly isKillUnconfirmed: boolean;
    })
  /** Exit published, screen closed. Waits to be reaped. */
  | { readonly kind: "settled"; readonly seat: SeatName; readonly exit: SeatExit }
  /**
   * The seat's stop never ended it. Exit is published, and the name stays blocked until a later stop ends the scope and
   * nothing is left of the leader, or for this daemon's life. `pid` is the leader's, undefined when it had exited.
   */
  | {
      readonly kind: "stuck";
      readonly seat: SeatName;
      readonly pid: number | undefined;
      readonly scope: ScopeName | undefined;
      readonly exit: SeatExit;
    }
  | { readonly kind: "removed"; readonly seat: SeatName };

export type SeatLifecycleEvent =
  /** A spawn passed argument checks. The service reports the capacity and trust verdicts. */
  | {
      readonly kind: "spawnRequested";
      readonly isIsolated?: boolean;
      readonly at: number;
      readonly isCapacityOpen: boolean;
      readonly isProviderTrusted: boolean;
      readonly scopeStops: ScopeStopLimits;
    }
  | { readonly kind: "spawnFailed"; readonly reason: string }
  /**
   * A terminal the terminal holder kept across a restart of this daemon belongs to this seat, whose
   * episode is still open (docs/architecture.md section 6.2). Its process runs on: nothing is started.
   */
  | {
      readonly kind: "adopted";
      readonly isIsolated?: boolean;
      readonly pid: number;
      readonly scope: ScopeName | undefined;
      /** When the process started, on this daemon's monotonic clock. */
      readonly spawnedAt: number;
      readonly scopeStops: ScopeStopLimits;
    }
  | {
      readonly kind: "spawnSucceeded";
      readonly at: number;
      readonly pid: number;
      readonly scope: ScopeName | undefined;
    }
  | {
      readonly kind: "processExited";
      readonly at: number;
      readonly exit: SeatExit;
      /** Whether this host holds a memory cap on the seat, which a SIGKILL is suspected of; absent, it does. */
      readonly isMemoryCapHeld?: boolean;
    }
  /**
   * The seat is to be killed. `isAlreadyDelivered` says a Stop by episode was delivered before this event, which is proof
   * the kill landed; without it the request proves nothing, and `killed` waits for proof.
   */
  | { readonly kind: "killRequested"; readonly isAlreadyDelivered?: boolean }
  /**
   * A pipe seat's caller replaced the program under the seat, and this is the new process's pid (docs/architecture.md
   * section 2.1). The seat, its episode and its name stay; only the pid its transcript is found by and signals go to
   * changes. A seat being killed ends that process too.
   */
  | { readonly kind: "leaderReplaced"; readonly pid: number }
  /**
   * The leader is gone and no exit was delivered (`pty/Lifecycle.kt:1508-1531`). `cause`
   * says why none was, where that is known; `isLifeEnded` that the leader's recorded life is proven ended.
   */
  | { readonly kind: "leaderVanished"; readonly cause?: string; readonly isLifeEnded?: boolean }
  /**
   * The screen engine refused a chunk (`events/SeatAttach.kt:652-667`). The name is the legacy's, whose hard cap
   * on unparsed output is gone here: nothing waits ahead of the parser (06-state-machines.md, section 4).
   */
  | { readonly kind: "backlogHardCap"; readonly cause: string }
  /**
   * The containment answered `stopped` or `gone`. Either proves the scope empty; only `stopped` proves a kill landed,
   * since `gone` found nothing to stop.
   */
  | { readonly kind: "scopeStopped"; readonly outcome: "stopped" | "gone" }
  /** A stop failed, or one that answered left a leader whose end nobody reported and nothing proves. */
  | { readonly kind: "scopeStopFailed"; readonly reason: string }
  | { readonly kind: "reaped" };

export type SeatEffect =
  | { readonly kind: "mintToken" }
  | { readonly kind: "revokeToken" }
  | { readonly kind: "refuseSpawn"; readonly refusal: SpawnRefusal }
  | { readonly kind: "replySpawnFailed"; readonly reason: string }
  | { readonly kind: "openEpisode" }
  | { readonly kind: "openScreen" }
  /** An adopted seat's token, as the tag its terminal was spawned with holds it, is taken again. */
  | { readonly kind: "restoreToken" }
  /** An adopted seat's screen opens rebuilt from its terminal's replay. */
  | { readonly kind: "restoreScreen" }
  /** The running extensions hear of the episode, after its screen opened (docs/architecture.md section 6.3). */
  | { readonly kind: "extendEpisode" }
  /** Stops the seat's scope, and its leader where that leaves it; a seat with no scope has only its leader to stop. */
  | { readonly kind: "stopScope"; readonly scope: ScopeName | undefined; readonly attempt: number }
  | {
      readonly kind: "scheduleScopeStop";
      readonly scope: ScopeName | undefined;
      readonly attempt: number;
      readonly delayMs: number;
    }
  /** Kills the leader through its own handle while a failed stop waits to be tried again. */
  | { readonly kind: "killProcess" }
  /**
   * The open episode's pid becomes the replacement program's pid, so transcript lookups dated by this episode find the
   * program now running under the seat (docs/architecture.md section 2.1). Its start stays the process's, the launch's.
   */
  | { readonly kind: "replaceProcessPid"; readonly pid: number }
  /** First stamp wins. `cause` is journaled beside it as `episode_truncation_cause` when this stamp won. */
  | { readonly kind: "stampEpisode"; readonly reason: EpisodeEnd; readonly cause: string | undefined }
  | { readonly kind: "publishExit"; readonly exit: SeatExit }
  | { readonly kind: "closeScreen" }
  | { readonly kind: "freeName" }
  | {
      readonly kind: "rejected";
      readonly event: SeatLifecycleEvent["kind"];
      readonly state: SeatState["kind"];
    };

export interface SeatTransition {
  readonly state: SeatState;
  readonly effects: readonly SeatEffect[];
}

/** The `end_reason` spelling of each ending, as the legacy journal and the `episodes` table write it. */
export const EPISODE_END_NAMES: Readonly<Record<EpisodeEnd, string>> = {
  natural: "natural",
  signaled: "signaled",
  killed: "killed",
  spawnFailed: "spawn_failed",
  faultTruncated: "fault_truncated",
  daemonShutdown: "daemon_shutdown",
};

/**
 * A JSON value: what the terminal holder keeps beside a terminal for the daemon, reading none of it
 * (docs/architecture.md section 4, `tag`).
 */
export type HeldTag =
  | null
  | boolean
  | number
  | string
  | readonly HeldTag[]
  | { readonly [field: string]: HeldTag };

/** The signals the `signal` verb may send a seat. The server parses the wire string into one. */
export type SeatSignal =
  | "SIGHUP"
  | "SIGINT"
  | "SIGQUIT"
  | "SIGTERM"
  | "SIGKILL"
  | "SIGUSR1"
  | "SIGUSR2"
  | "SIGCONT"
  | "SIGSTOP"
  | "SIGTSTP"
  | "SIGWINCH";

/** A spawn whose arguments the server has already parsed (`docs/agent-integration.md`, `spawn`). */
export interface SpawnRequest {
  readonly isolation?: IsolationIdentity | undefined;
  /** Internal automatic restoration identity, persisted in the terminal holder's tag. */
  readonly recoveryAttempt?: string | undefined;
  readonly seat: SeatName;
  /** A bare allowlisted name or an absolute path, judged by `provider-trust.policy.ts`. */
  readonly provider: string;
  /** Undefined runs the seat in the daemon's working directory, as the legacy's `.` does. */
  readonly workDir: AbsolutePath | undefined;
  readonly episodeLabel: string | undefined;
  readonly extraArgs: readonly string[];
  /** The caller's environment, untrusted. `spawn-env.policy.ts` filters it. */
  readonly env: Readonly<Record<string, string>>;
  /**
   * The model the seat sees as `SEATD_SEAT_MODEL` and `TORAD_SEAT_MODEL`; the parse already took
   * protocol 1's lineage model id.
   */
  readonly model: string | undefined;
  /**
   * The opaque labels the episode is stamped with, protocol 1's fields mapped in. The core reads
   * only `episodeLabel`, which `episodeLabel` above already carries (docs/architecture.md section 1.3).
   */
  readonly labels: LabelMap;
  /** Who asked. Spawn refusals are journaled once per requester and failure class. */
  readonly requester: Principal;
  /** Names the seat's environment goes without, whatever `env` holds (`spawn-options`). */
  readonly unsetEnv?: readonly string[] | undefined;
  /** The seat stays, its screen readable, once its process exits, until it is killed or respawned. */
  readonly shouldRemainOnExit?: boolean | undefined;
  /** A file every byte the seat's process writes is appended to, from its first. */
  readonly outputLog?: AbsolutePath | undefined;
  /** The retained output prefix budget, including bytes already in the selected file. */
  readonly outputLogMaxBytes?: number | undefined;
  /** Undefined uses the canonical 80x24 grid. */
  readonly size?: GridSize | undefined;
  readonly group?: SeatGroup | undefined;
  /** The seat's own caps, each held under the daemon's ceiling for a seat; a cap left out takes the daemon's. */
  readonly limits?: CapAmounts | undefined;
  readonly work?: WorkLabel | undefined;
  /**
   * The harness session the launch resumes, which no verb answers: the argv `seatInfo` and `status` show has it
   * written as `{session}` (docs/cli-reference.md section 5). Undefined for a launch that resumes none.
   */
  readonly session?: string | undefined;
  /** Optional classification (`"interactive"` default or `"worker"`), persisted on the episode and holder tag. */
  readonly kind?: SeatKind | undefined;
  /** Marks a short-lived automated seat (`false` default). */
  readonly isEphemeral?: boolean | undefined;
  /** Bounded key/value metadata tags (`{}` default). */
  readonly tags?: Readonly<Record<string, string>> | undefined;
}

/** A seat in the live registry, from the spawn's admission until it is reaped. */
export interface SeatRecord {
  readonly seat: SeatName;
  readonly state: SeatState;
  readonly executable: AbsolutePath;
  /** A trusted login shell rather than an agent harness; the shell-seat submit wall refuses these. */
  readonly isShell: boolean;
  readonly pid: number | undefined;
  readonly episode: EpisodeId | undefined;
  readonly episodeLabel: string | undefined;
  /** Wall-clock start of this generation's open episode, not of this daemon's attachment. */
  readonly run?: number | undefined;
  readonly isKillRequested: boolean;
}

/** The seat has no process to take the request: it was never spawned, or it has exited. */
export interface SeatGone {
  readonly kind: "seatGone";
  readonly seat: SeatName;
}

/** The seat's leader is this daemon itself, which ends no seat by ending itself. */
export interface SeatRunsDaemon {
  readonly kind: "seatRunsDaemon";
  readonly seat: SeatName;
}
