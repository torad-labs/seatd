import type { ContainmentMembership } from "@seatd/host/containment-membership.port";
import type { ProcessSignals } from "@seatd/host/process-signals.port";
import type { ProcessStart } from "@seatd/host/process-start";
import type { PipeModelSwitch } from "@seatd/pipe-plan/model-switch";
import type { IsolationSummary } from "@seatd/protocol/isolation.types";
import type { SeatIsolation } from "#features/seats/seat-isolation.port.ts";
import type { AbsolutePath } from "#kernel/absolute-path.ts";
import type { Clock } from "#kernel/clock.port.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import type { JournalRepository } from "#kernel/journal.repository.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { CapCeilings } from "#kernel/seat-caps.ts";
import type { SeatKind } from "#kernel/seat-classification.ts";
import type { SeatGroup } from "#kernel/seat-group.ts";
import type { SeatInputGate } from "#kernel/seat-input-gate.ts";
import type { NewSeatNameRefusal, SeatName } from "#kernel/seat-name.ts";
import type { WorkLabel } from "#kernel/work-label.ts";
import type { EpisodeRepository } from "./episode.repository.ts";
import type { EpisodeExtensions, ReplyFields } from "./episode-extensions.port.ts";
import type { ExecutableLookup } from "./executable-lookup.port.ts";
import type { ProviderTrustSettings } from "./provider-trust.policy.ts";
import type { SeatRepository } from "./seat.repository.ts";
import type { EpisodeEnd, SeatExit } from "./seat.types.ts";
import type { SeatCredentials } from "./seat-credentials.port.ts";
import type { SeatFacts } from "./seat-facts.port.ts";
import type { SeatForeground } from "./seat-foreground.port.ts";
import type { SeatHolding } from "./seat-holding.port.ts";
import type { SeatLauncher } from "./seat-launcher.port.ts";
import type { SeatNameRepository } from "./seat-name.repository.ts";
import type { SeatNotices } from "./seat-notices.port.ts";
import type { SeatOutputLogs } from "./seat-output-log.port.ts";
import type { PidControl, TreeStop } from "./seat-pipe.port.ts";
import type { SeatProcessInspector } from "./seat-process-inspection.port.ts";
import type { ScopeStopLimits } from "./seat-scope-stop.types.ts";
import type { ScopeLimits, SeatScopes } from "./seat-scopes.port.ts";
import type { SeatScreens } from "./seat-screens.port.ts";
import type { SeatStorage } from "./seat-storage.port.ts";

/** Seat configuration, from `daemon-config.ts`. */
export interface SeatLimits {
  /** `SEATD_MAX_SEATS`. */
  readonly maxSeats: number;
  /** How often and how far apart a failed scope stop is retried: 5 attempts, 2 s apart by default. */
  readonly scopeStops: ScopeStopLimits;
  readonly scopeLimits: ScopeLimits;
  /**
   * The most a spawn may ask of each of its seat's caps: the caps every seat runs under unless it asks less, and for
   * a weight, `SEATD_SEAT_CPU_WEIGHT` and `SEATD_SEAT_IO_WEIGHT` or the default of 100 (28-seat-groups.md).
   */
  readonly capCeilings: CapCeilings;
  /** How long a spawn, a capacity wait or the daemon's start waits for a survivor scan, which goes on past it. */
  readonly survivorScanTimeoutMs: number;
  /** How often a seat whose screen changed sends the terminal holder a checkpoint: 30 s (docs/architecture.md section 5). */
  readonly checkpointIntervalMs: number;
  /** Where a spawn with no `workDir` runs: the daemon's working directory. */
  readonly defaultWorkDir: AbsolutePath;
  /** Configurable environment denylist; absent uses the small loader/function default. */
  readonly envDenylist?: readonly string[] | undefined;
  /**
   * The longest name a new seat may have under the daemon's root, so its inbox socket fits the host's socket path
   * limit (`newSeatNameRefusal`); absent, 64 bytes.
   */
  readonly nameMaxBytes?: number | undefined;
}

/** What provider trust reads: the daemon's own settings, and the files they name. */
export interface ProviderTrust {
  readonly settings: ProviderTrustSettings;
  readonly files: ExecutableLookup;
}

export interface SeatServiceDeps {
  readonly pipeGeneration: string;
  readonly isolation?: SeatIsolation | undefined;
  readonly launcher: SeatLauncher;
  /**
   * The terminal holder's side of the launcher, when the seats' terminals live in it
   * (docs/architecture.md section 6). Undefined when they live in this process, and a planned stop
   * then ends every seat (section 6.5).
   */
  readonly holding: SeatHolding | undefined;
  readonly scopes: SeatScopes;
  /** Who is in a seat's scope, which tells a leader that left it (@seatd/host). */
  readonly membership: ContainmentMembership;
  /**
   * Which life of its pid a seat's leader is, read as it becomes the seat's, whether that life is still there, and the
   * kill sent to that life alone when the holder that held it is lost (@seatd/host). Absent, a leader is known by its
   * pid alone.
   */
  readonly lives?: Pick<ProcessSignals, "lifeOf" | "presenceOf" | "signal"> | undefined;
  /**
   * The daemon's own pid. A daemon started by hand as a held seat's program (`exec seatd-daemon`) leads that seat, and
   * refuses to end it. Absent, no seat is taken for the daemon's.
   */
  readonly daemonPid?: number | undefined;
  readonly registry: SeatRepository;
  readonly episodes: EpisodeRepository;
  readonly journal: JournalRepository;
  /** The transaction the episode and journal writes share. */
  readonly storage: SeatStorage;
  readonly credentials: SeatCredentials;
  readonly screens: SeatScreens;
  readonly extensions: EpisodeExtensions;
  readonly notices: SeatNotices;
  /** Who hears each committed seat transition and change of screen (`seat-facts.port.ts`). */
  readonly facts: SeatFacts;
  readonly trust: ProviderTrust;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly limits: SeatLimits;
  /** The one gate every writer to a seat shares; `write` types in its turn (kernel/seat-input-gate.ts). */
  readonly seatInput: SeatInputGate;
  /** Where `logOutput` and a spawn's `outputLog` copy a seat's output. Absent, neither is served. */
  readonly outputLogs?: SeatOutputLogs | undefined;
  /** Which program holds a seat's terminal, for `seatInfo`. Absent, it reports none. */
  readonly foreground?: SeatForeground | undefined;
  /** Signals, stops and liveness for pipe seats' processes, which no terminal holds (docs/architecture.md). */
  readonly pids?: (PidControl & TreeStop) | undefined;
  /**
   * The model switch a program's profile names, handed in its pipe seat's plan so the launcher can swap the program
   * under the seat (docs/architecture.md section 2.1). Absent, every line reaches the program the launcher started.
   */
  readonly pipeUsageOf?: ((executable: AbsolutePath) => "turn" | undefined) | undefined;
  readonly pipeModelSwitchOf?: ((executable: AbsolutePath) => PipeModelSwitch | undefined) | undefined;
  /** All configured model switches for a pipe seat's program, for multi-provider live model switching. */
  readonly pipeModelSwitchesOf?:
    | ((executable: AbsolutePath) => readonly PipeModelSwitch[] | undefined)
    | undefined;
  /** Bounded scope/tree and terminal evidence for `seatProcessCheck`. Absent fails every query closed. */
  readonly processInspector?: SeatProcessInspector | undefined;
  /**
   * The arguments a seat's process starts with, given the spawn's: a harness that names its sessions by an argument
   * gains the seat's name, unless the session the launch runs keeps a name a person gave it (docs/architecture.md
   * section 3). Absent, the spawn's own.
   */
  launchArguments?(launch: {
    readonly seat: SeatName;
    readonly executable: AbsolutePath;
    readonly isShell: boolean;
    readonly args: readonly string[];
    /** The harness session the launch resumes, or the new one it pins; undefined when the spawn names none. */
    readonly session: string | undefined;
    readonly workDir: AbsolutePath | undefined;
    /** The environment the process starts with, which the harness's transcript paths may read. */
    readonly env: Readonly<Record<string, string>>;
    /** Every name the seat has been called by, which a session's name is never taken for a person's. */
    readonly names: readonly SeatName[];
  }): readonly string[];
  /**
   * The renames of running seats, kept so a later daemon that takes them over from the terminal holder calls them
   * by their new names (docs/architecture.md section 5). Absent, a rename lasts this daemon's life.
   */
  readonly seatNames?: SeatNameRepository | undefined;
  /**
   * A renamed seat's process ended: what it is declared as moves from the name it was launched under to the one it
   * is called by, so its next episode runs under that name. Composition moves the rows other features keep.
   */
  readonly onNameFolded?: ((fold: SeatNameFold) => void) | undefined;
  /** Whether an automatic launch in holder metadata was durably cancelled before a daemon crash. */
  isRecoveryCancelled?(seat: SeatName, attempt: string): boolean;
  isRecoveryPending?(seat: SeatName, attempt: string): boolean;
  recordRecoveryScope?(launch: {
    readonly seat: SeatName;
    readonly attempt: string;
    readonly scope: ScopeName;
  }): boolean;
  /** Replays durable cleanup even when the cancelled terminal was released by an earlier daemon. */
  cleanupCancelledRecoveryScopes?(): Promise<boolean>;
}

/** A renamed seat whose process ended: its launched name, the name it is called by, and the episode that ran. */
export interface SeatNameFold {
  readonly seat: SeatName;
  readonly name: SeatName;
  readonly episode: EpisodeId;
}

export interface SpawnedSeat {
  readonly seat: SeatName;
  readonly pid: number;
  readonly token: string;
  /**
   * What the running extensions answered for the episode, which the spawn reply appends after its
   * own keys. Nothing when no extension runs.
   */
  readonly extensionFields: ReplyFields;
  /** The episode this spawn's generation opened, for connection-loss ownership. */
  readonly episode: EpisodeId | undefined;
}

export type SpawnFailure =
  | { readonly kind: "shuttingDown" }
  | { readonly kind: "alreadyLive"; readonly seat: SeatName }
  | { readonly kind: "labelTaken"; readonly label: string }
  | { readonly kind: "capacityExhausted"; readonly detail: string }
  | { readonly kind: "providerUntrusted"; readonly detail: string }
  | { readonly kind: "launchFailed"; readonly reason: string }
  /** A name a new seat may not have, refused before anything is minted or launched (`newSeatNameRefusal`). */
  | { readonly kind: "nameRefused"; readonly refusal: NewSeatNameRefusal }
  /** A cap the spawn asked of its seat above the daemon's ceiling, refused before anything is minted or launched. */
  | { readonly kind: "capAboveCeiling"; readonly reason: string }
  /** A cap the spawn asked of its own seat that this host's containment cannot hold. */
  | { readonly kind: "capNotHeld"; readonly reason: string };

/**
 * What a seat runs, where, for whom and since when: the facts `seatInfo`, `status` and attach show, so a seat whose
 * program draws nothing can still be told apart (docs/agent-integration.md section 3.1).
 */
export interface SeatLaunchFacts {
  readonly isolation?: IsolationSummary | undefined;
  /** The program and its arguments as executed; undefined until the generation's process exists. */
  readonly argv: readonly string[] | undefined;
  readonly workDir: AbsolutePath;
  /**
   * Who asked for the launch, spelled as `formatPrincipal` spells a principal on the wire: `host`, a role's name or
   * `seat:<name>`. Undefined for a seat adopted from a tag an earlier release wrote, which kept no launch.
   */
  readonly requester: string | undefined;
  /** When the process started, epoch milliseconds; undefined until it has. */
  readonly startedAt: number | undefined;
}

/** One row of the `list` verb (`docs/agent-integration.md`). */
export interface SeatSummary {
  /** The name the seat's process was launched under, which every part of the daemon keys it by. */
  readonly seat: SeatName;
  /** The name it is called by: `seat`, or the one a rename gave it while it runs (docs/architecture.md section 5). */
  readonly name: SeatName;
  readonly pid: number | undefined;
  /** The start of the life of `pid` that became the seat's leader, where the host could read it then. */
  readonly leaderStart?: ProcessStart | undefined;
  /** The scope the seat's current generation runs in, while it holds one. */
  readonly scope: ScopeName | undefined;
  readonly episodeLabel: string | undefined;
  readonly hasExited: boolean;
  readonly exit: SeatExit | undefined;
  /** The folder the seat's program was launched in; undefined only for a seat with no generation of its own. */
  readonly workDir: AbsolutePath | undefined;
  /** The resource group the seat runs in (28-seat-groups.md), when it has one. */
  readonly group: SeatGroup | undefined;
  /** The work the seat is part of, as its caller labelled it, when one did. */
  readonly work: WorkLabel | undefined;
  /** A pipe seat: its caller started its process and keeps its input and output (docs/architecture.md). */
  readonly isPipe: boolean;
  /** The Claude Desktop session that started a pipe seat, which a verb may name in place of the seat. */
  readonly hostSession?: string | undefined;
  /** The live generation’s episode start, unchanged by reattachment or a model switch. */
  readonly run?: number | undefined;
  /** What the seat's current generation runs and who started it; undefined for a seat with no generation of its own. */
  readonly launch: SeatLaunchFacts | undefined;
  /** Stable episode-scoped identifier (`seat_<episode>`) while an episode is open or retained. */
  readonly id?: string | undefined;
  /** Optional classification (`"interactive"` default or `"worker"`). */
  readonly kind?: SeatKind | undefined;
  /** Whether the seat is marked ephemeral (`false` default). */
  readonly isEphemeral?: boolean | undefined;
  /** Bounded key/value metadata tags (`{}` default). */
  readonly tags?: Readonly<Record<string, string>> | undefined;
}

/** Exit facts recorded for a seat name or `seat_<episode>` id that is no longer running. */
export interface ExitedSeatFacts {
  readonly seat: SeatName;
  readonly endedAt: number | undefined;
  readonly endReason: EpisodeEnd | undefined;
  readonly exit: SeatExit | undefined;
  readonly isSeatId: boolean;
}
