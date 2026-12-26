import type { ExactProcess } from "@seatd/host/process-signals.port";
import type { AbsolutePath } from "#kernel/absolute-path.ts";
import type { TimerId } from "#kernel/clock.port.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import type { JournalBody, JournalKind } from "#kernel/journal.repository.ts";
import type { LabelMap } from "#kernel/label-map.ts";
import type { Result } from "#kernel/result.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatClassification } from "#kernel/seat-classification.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { TerminalStamp } from "./episode.repository.ts";
import type { ReplyFields } from "./episode-extensions.port.ts";
import type { EpisodeEnd, SeatRecord, SpawnRequest } from "./seat.types.ts";
import type { CapacityWaiter } from "./seat-capacity-wait.types.ts";
import { createSeatFactOutbox, type SeatFactOutbox, screensPublishing } from "./seat-fact-outbox.service.ts";
import type { SeatPressureCounts } from "./seat-input.types.ts";
import type { SeatProcess } from "./seat-launcher.port.ts";
import type { OutputLogSink } from "./seat-output-log.port.ts";
import type { ExternalLaunch } from "./seat-pipe.port.ts";
import type { ScopeStopOutcome } from "./seat-scopes.port.ts";
import type { SeatServiceDeps, SpawnFailure } from "./seat-service-deps.port.ts";
import type { TerminalReplay } from "./terminal-holder.port.ts";

/**
 * What one generation's process was started as: the argv it was executed with, the profile's arguments included, and
 * when it started on the wall clock. An adopted seat's comes from its terminal's tag and the holder's spawn time, so
 * it survives a restart of the daemon (20-terminal-holder.md section 6.2).
 */
export interface SeatLaunched {
  /** The argv as the verbs show it (`shownArgvOf`), written once here as every read of the seat's row answers it. */
  readonly shownArgv: readonly string[];
  /** Epoch milliseconds. */
  readonly startedAt: number;
}

/** What the service holds for one generation of a seat beside its record. */
export interface SeatRuntime {
  /** Set once the generation's process exists; undefined while it is still being launched, or never was. */
  launched: SeatLaunched | undefined;
  process: SeatProcess | undefined;
  /**
   * The life of the process that became this generation's leader, read when it did, while its pid was still its own.
   * Undefined until then, and where neither the host nor an earlier daemon's store names it.
   */
  leader?: ExactProcess | undefined;
  token: string | undefined;
  extensionFields: ReplyFields;
  /** Whether the screen service holds a screen for the seat, or the text a frozen one kept (`SeatScreens.freeze`). */
  isScreenOpen: boolean;
  /** False once the screen's parser failed, so no further chunk reaches it. */
  isFeeding: boolean;
  rawTerminals?: Set<symbol>;
  /** A racing exit is classified after this generation learns if its Stop was delivered. */
  exactStop?: Promise<boolean> | undefined;
  stopTimer: TimerId | undefined;
  /** The scope stop most recently started; a kill waits for it to answer. */
  pendingStop: Promise<ScopeStopOutcome> | undefined;
  /** The labels the spawn stamps on this generation's episode (17-evaluation-layer.md section 1.4). */
  readonly labels: LabelMap;
  /** First-class classification (`kind`, `ephemeral`, `tags`), kept from spawn or adoption across restarts. */
  readonly classification: SeatClassification;
  /**
   * What rebuilds an adopted seat's screen, held from its adoption until `restoreScreen` opens the
   * screen with it (20-terminal-holder.md section 6.2). Undefined for a seat this daemon spawned.
   */
  replay: TerminalReplay | undefined;
  /** The screen revision the last checkpoint drew, so an unchanged screen is not drawn again. */
  checkpointedRevision: number | undefined;
  /**
   * The spawn this generation came from, which `respawn` starts the seat again from. Undefined for a seat
   * adopted from the terminal holder, whose spawn an earlier daemon took.
   */
  readonly request: SpawnRequest | undefined;
  /**
   * The folder the seat's program was launched in: its spawn's, or the daemon's own when the spawn named none,
   * or, for an adopted seat, the one its terminal's tag says it was launched in. `list` shows it as `workDir`.
   */
  readonly workDir: AbsolutePath;
  /** The seat stays, its screen readable, once its process exits, until it is killed or respawned. */
  readonly isRetainedOnExit: boolean;
  /** Where every byte the process writes is copied, while a log is set (`logOutput`). */
  outputLog: OutputLogSink | undefined;
  /**
   * A pipe seat's launch, whose caller starts and keeps the process with its own input and output
   * (32-pipe-seats.md). Undefined for a seat on a terminal.
   */
  readonly external?: ExternalLaunch | undefined;
  /** What pressure cost this generation since it began: refused input and dropped output (`seat-pressure.service.ts`). */
  readonly pressure: SeatPressureCounts;
}

export type Admission = Result<{ readonly runtime: SeatRuntime }, SpawnFailure>;

/** A launch from its call to its answer. */
export interface LaunchAttempt {
  readonly answered: Promise<unknown>;
  /** Aborted by a stop asked for while the launch is to follow the seat's current generation. */
  readonly stop: AbortController;
}

/** An episode's terminal stamp as the service decided it, kept until its write lands. */
export interface DecidedStamp {
  readonly seat: SeatName;
  readonly episode: EpisodeId;
  readonly terminal: TerminalStamp;
}

/**
 * What the seat service keeps between calls: its ports and the state its closures held before the
 * service was split by concern. Every field is the service's alone, and the service is one turn at a
 * time, so none of it is guarded.
 */
export interface SeatCore {
  /** The service's ports; `screens` among them commits each change of screen to `facts`. */
  readonly deps: SeatServiceDeps;
  /** Where every transition commits the fact it is, published once the outermost seat operation returns. */
  readonly facts: SeatFactOutbox;
  readonly runtimes: Map<SeatName, SeatRuntime>;
  /**
   * The settled natural exits kept for `list`, oldest first. A name leaves the moment its record is
   * reaped, so a respawned name is never counted twice and an old entry never reaps a newer exit.
   */
  readonly tombstones: Set<SeatName>;
  readonly rejectionMarkers: Set<string>;
  readonly settleWaiters: Set<() => void>;
  /**
   * Terminal stamps decided but not yet written, by episode, oldest first. A stamp's transaction that
   * threw was undone whole, so its episode is still open on disk and its journal has no line for it.
   * The stamp waits here and is written again before every later stamp and labeled admission, on a
   * timer, and at drain. Until it lands its episode counts as unsettled, so the daemon withholds the
   * graceful marker and the next start recovers the episode. The seat's teardown never waits on it.
   */
  readonly pendingStamps: Map<EpisodeId, DecidedStamp>;
  /**
   * How each episode ended, by the stamp that won, written or still pending, kept until its
   * generation's exit is published with it. The exit reads the end from here, never from storage,
   * so a disk that stops reading after the stamp landed cannot take the end from the exit
   * (17-evaluation-layer.md section 4).
   */
  readonly winningEnds: Map<EpisodeId, EpisodeEnd>;
  /** Every launch not yet answered, by the name it was asked for: what `awaitSpawns` waits on. */
  readonly spawnsInFlight: Map<SeatName, Set<LaunchAttempt>>;
  /** Aborted once no spawn is taken any more, at the quiesce or a handover: it ends every wait that would hold either. */
  readonly quiesced: AbortController;
  /** The last survivors a scan that answered found. A failed scan leaves them standing. */
  survivors: readonly ScopeName[];
  /**
   * Whether `survivors` came from a scan that answered. Until one does, every admission scans first,
   * so an unknown set is never trusted as zero (`pty/Lifecycle.kt:959-1013`; `server/Dispatch.kt:876-884`).
   */
  isSurvivorSetKnown: boolean;
  /** Why no scan on this host can answer, once one said so: a launch is refused with it rather than left waiting. */
  survivorScanImpossible: string | undefined;
  /** The scan in flight, which concurrent admissions join instead of starting another. */
  survivorScan: Promise<void> | undefined;
  /** Callers held until a spawn would be admitted (`waitCapacity`). Each leaves the set as it is answered. */
  readonly capacityWaiters: Set<CapacityWaiter>;
  /**
   * How to let go each caller still waiting for the host's answer, not yet held: the quiesce does, as the host may take
   * longer than it.
   */
  readonly capacityArrivals: Set<() => void>;
  /** The next time the held callers' slots are asked of the host again, as a refused spawn asks; only while any wait. */
  capacityRecheck: TimerId | undefined;
  /**
   * The held callers' question to the host while it is out, which arriving callers join instead of asking again. It
   * answers whether a scan another path had in flight as it began has answered since.
   */
  capacityAsk: Promise<boolean> | undefined;
  /**
   * Whether a change asked while the question was out, or a scan in flight as the question began has answered since,
   * so one more is asked once it is answered.
   */
  isCapacityAskDue: boolean;
  /** When the host last answered the callers' question, on the monotonic clock; an arrival within a period reuses it. */
  capacityAnsweredAtMs: number | undefined;
  isDraining: boolean;
  /**
   * Whether the drain under way hands the seats to the terminal holder for the next daemon instead
   * of ending them (20-terminal-holder.md section 6.3). It stays set once the handover is done.
   */
  isHandingOver: boolean;
  stampRetry: TimerId | undefined;
  /**
   * What each renamed seat is called, by the name its process was launched under, which stays its key here for the
   * process's life (33-session-names.md section 5).
   */
  readonly callings: Map<SeatName, SeatCalling>;
  /** The launched name of the seat each new name calls. */
  readonly keysByName: Map<SeatName, SeatName>;
}

/** What a renamed seat is called, beside the name its process was launched under (seat-names.service.ts). */
export interface SeatCalling {
  name: SeatName;
  /** The episode that was running at the rename, which a later daemon checks before calling the seat so again. */
  readonly episode: EpisodeId;
  /** Every name the seat was called by since its launch, the launched one first. */
  readonly earlier: SeatName[];
  /** The process ended and what the seat is declared as moved to `name`; the alias lasts while its record does. */
  isFolded: boolean;
}

/** One generation of one seat, as the lifecycle events and effects address it. */
export interface SeatGeneration {
  readonly core: SeatCore;
  readonly seat: SeatName;
  readonly runtime: SeatRuntime;
}

export function createSeatCore(deps: SeatServiceDeps): SeatCore {
  const facts = createSeatFactOutbox(deps.facts, deps.logger);
  return {
    deps: { ...deps, screens: screensPublishing(deps.screens, facts) },
    facts,
    runtimes: new Map<SeatName, SeatRuntime>(),
    tombstones: new Set<SeatName>(),
    rejectionMarkers: new Set<string>(),
    settleWaiters: new Set<() => void>(),
    pendingStamps: new Map<EpisodeId, DecidedStamp>(),
    winningEnds: new Map<EpisodeId, EpisodeEnd>(),
    spawnsInFlight: new Map<SeatName, Set<LaunchAttempt>>(),
    quiesced: new AbortController(),
    survivors: [],
    isSurvivorSetKnown: false,
    survivorScanImpossible: undefined,
    survivorScan: undefined,
    capacityWaiters: new Set<CapacityWaiter>(),
    capacityArrivals: new Set<() => void>(),
    capacityRecheck: undefined,
    capacityAsk: undefined,
    isCapacityAskDue: false,
    capacityAnsweredAtMs: undefined,
    isDraining: false,
    isHandingOver: false,
    stampRetry: undefined,
    callings: new Map<SeatName, SeatCalling>(),
    keysByName: new Map<SeatName, SeatName>(),
  };
}

/** Whether `runtime` is still the generation the seat's name maps to. */
export function isCurrent(generation: SeatGeneration): boolean {
  return generation.core.runtimes.get(generation.seat) === generation.runtime;
}

/** Whether the seat's running leader is this daemon itself: the kill of that seat would be the daemon's own. */
export function isLedByDaemon(core: SeatCore, record: SeatRecord): boolean {
  return record.state.kind === "live" && record.state.pid === core.deps.daemonPid;
}

export function appendJournal(
  core: SeatCore,
  kind: JournalKind,
  entry: { seat: SeatName; episode: EpisodeId | undefined; body: JournalBody },
): void {
  core.deps.journal.append({ kind, seat: entry.seat, episode: entry.episode, body: entry.body });
}
