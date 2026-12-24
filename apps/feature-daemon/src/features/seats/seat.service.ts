import type { Delivery } from "@seatd/host/process-signals.port";
import type { SeatIsolation } from "#features/seats/seat-isolation.port.ts";
import type { AbsolutePath } from "#kernel/absolute-path.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import type { GridSize } from "#kernel/grid-size.ts";
import type { Result } from "#kernel/result.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatGone, SeatRunsDaemon, SeatSignal, SpawnRequest } from "./seat.types.ts";
import type { AdoptedSeat } from "./seat-adoption.service.ts";
import { capacityCount } from "./seat-capacity.service.ts";
import { endCapacityWaits, waitCapacity } from "./seat-capacity-wait.service.ts";
import type { CapacityWaitOutcome, CapacityWaitRequest } from "./seat-capacity-wait.types.ts";
import {
  delegateTerminalReplies,
  type EpisodeStop,
  forgetExitedSeat,
  killEpisode,
  killSeat,
  resizeSeat,
  signalSeat,
  signalSeatLeader,
} from "./seat-control.service.ts";
import { createSeatCore, type SeatCore } from "./seat-core.service.ts";
import { dispatch } from "./seat-dispatch.service.ts";
import { recoverOpenEpisodes } from "./seat-drain.service.ts";
import { exitedSeatFacts } from "./seat-exited.service.ts";
import type { HolderReturnListener } from "./seat-handover.service.ts";
import { holdingParts, type SeatDrainOptions } from "./seat-holding-parts.service.ts";
import { seatWrites } from "./seat-input.service.ts";
import type { SeatPressure, SeatWriteFailure, WriteOptions } from "./seat-input.types.ts";
import { isolationControls } from "./seat-isolation-controls.service.ts";
import { programPlaces, recordLeader } from "./seat-leader-life.service.ts";
import {
  isNameTaken,
  namesOfSeat,
  renameLiveSeat,
  type SeatRenamed,
  type SeatRenameRefusal,
  seatKeyOf,
  seatNameOf,
} from "./seat-names.service.ts";
import type { ExternalLaunch } from "./seat-pipe.port.ts";
import { createKilledLaunches } from "./seat-pipe-killed.service.ts";
import type { PipeAdoption, PipeAdoptRefusal } from "./seat-pipe-launch.port.ts";
import { createPipeLaunches, type PipeLaunches } from "./seat-pipes.service.ts";
import { seatPressure } from "./seat-pressure.service.ts";
import { checkSeatProcess, type SeatProcessCheck } from "./seat-process-check.service.ts";
import {
  isSeatAlive,
  isSeatAttachable,
  isSeatNameHeld,
  listSeats,
  liveEpisodeOf,
  liveRunOf,
  seatOfScope,
  seatSummary,
} from "./seat-queries.service.ts";
import { logRefusal } from "./seat-refusal-log.service.ts";
import type {
  ExitedSeatFacts,
  SeatServiceDeps,
  SeatSummary,
  SpawnedSeat,
  SpawnFailure,
} from "./seat-service-deps.port.ts";
import { sessionOfEpisode, sessionSentTo } from "./seat-session.service.ts";
import { awaitSpawns, startSpawn } from "./seat-spawn.service.ts";
import { reportUnheldDefaults } from "./seat-spawn-scope.service.ts";
import { scanSurvivors } from "./seat-survivors.service.ts";
import {
  type OutputLogRefusal,
  type RespawnChange,
  type RespawnFailure,
  respawnSeat,
  type SeatInfo,
  seatInfoOf,
  setOutputLog,
} from "./seat-tools.service.ts";

interface OutputLogOptions {
  readonly maxBytes?: number | undefined;
}

function pipeLaunchesOf(core: SeatCore): PipeLaunches {
  const { deps } = core;
  return createPipeLaunches({
    pipeGeneration: deps.pipeGeneration,
    // Input belongs to the process's session, not to the daemon that most recently adopted it.
    sessionOf: (seat: SeatName): EpisodeId | undefined => {
      const episode = deps.registry.get(seat)?.episode;
      if (episode === undefined) {
        return undefined;
      }
      return sessionOfEpisode(core, episode);
    },
    storedStartOf: ({ seat, pid, scope }: PipeAdoption): string | undefined => {
      const latest = deps.episodes.latestOf(seat);
      if (latest?.pid !== pid || latest.scope !== scope) {
        return undefined;
      }
      return latest.leaderStart;
    },
    isDraining: () => core.isDraining,
    clock: deps.clock,
    logger: deps.logger,
    membership: deps.membership,
    pids: deps.pids,
    credentials: deps.credentials,
    killed: createKilledLaunches(core),
    usageOf: deps.pipeUsageOf,
    modelSwitchOf: deps.pipeModelSwitchOf,
    modelSwitchesOf: deps.pipeModelSwitchesOf,
    onAdoptRefused: (refusal: PipeAdoptRefusal): void => {
      logRefusal(core, refusal);
    },
    onProcessReplaced: (seat: SeatName, pid: number): void => {
      const runtime = core.runtimes.get(seat);
      if (runtime !== undefined) {
        const generation = { core, seat, runtime };
        recordLeader(generation, pid);
        // The replacement is confirmed only now; events stamps pipe output with the live pid, as for a spawn.
        core.deps.notices.replaced?.(seat, { pid });
        dispatch(generation, { kind: "leaderReplaced", pid });
      }
    },
  });
}

export type { AdoptedSeat } from "./seat-adoption.service.ts";
export type { SeatRenamed, SeatRenameRefusal } from "./seat-names.service.ts";
export type { SeatProcessCheck } from "./seat-process-check.service.ts";
export type {
  ExitedSeatFacts,
  ProviderTrust,
  SeatLimits,
  SeatNameFold,
  SeatServiceDeps,
  SeatSummary,
  SpawnedSeat,
  SpawnFailure,
} from "./seat-service-deps.port.ts";
export type { OutputLogRefusal, RespawnChange, RespawnFailure, SeatInfo } from "./seat-tools.service.ts";

export interface SeatService {
  readonly isolation?: SeatIsolation | undefined;
  isIsolated?(seat: SeatName): boolean;
  stopIsolated?(seat: SeatName): Promise<boolean> | undefined;
  /** With `external`, a pipe seat: its caller starts the process with its own input and output (32-pipe-seats.md). */
  spawn(request: SpawnRequest, external?: ExternalLaunch): Promise<Result<SpawnedSeat, SpawnFailure>>;
  /** Pipe seats' launches, and what their callers report of the processes they started (32-pipe-seats.md). */
  readonly pipes: PipeLaunches;
  /** Whether the seat's current generation is a pipe seat, whose input is its caller's: it takes no typing. */
  isPipeSeat(seat: SeatName): boolean;
  /**
   * Keys to a live seat, typed in the seat's input turn: at once when no closed-loop submit holds or waits for
   * the seat, otherwise right after the submits already asked for, so they never land inside one. It answers for
   * the seat as it is now; keys queued for a seat that ends before their turn are dropped, never typed into a
   * later seat of the same name. The write and sendKey verbs and the wake turn type through this. Typed at once, an
   * `inputRefused` answer means no bytes were sent unless its reason is `holderLost`, when delivery is uncertain.
   * Queued behind a submit, the keys are admitted and a later failure is logged, never retried. A terminal that is
   * known to refuse them now refuses before they queue. `options.beforeTyping` runs after that check and before the
   * bytes go: a throw from it refuses the write with none sent.
   */
  write(seat: SeatName, bytes: Uint8Array, options?: WriteOptions): Result<void, SeatWriteFailure>;
  /**
   * Bytes to a live seat at once, outside the input turn. Only the closed-loop submit may, since it holds the
   * turn already. The submit feature's `SeatKeyboard` is this.
   */
  writeNow(seat: SeatName, bytes: Uint8Array): Result<void, SeatWriteFailure>;
  /**
   * The screen's answers to the program's own queries, at once and outside the input turn, since they never wait
   * behind keys. They reach the process as terminal replies, never as input, so a scripted seat does not play a
   * turn for them. The screen's `SeatReplies` is this, for the replies a deadline flush releases.
   */
  reply(seat: SeatName, bytes: Uint8Array): Result<void, SeatWriteFailure>;
  delegateTerminalReplies(seat: SeatName): (() => void) | undefined;
  resize(seat: SeatName, size: GridSize): Result<void, SeatGone>;
  signal(seat: SeatName, signal: SeatSignal): Result<void, SeatGone>;
  /** Sends `signal` to a live seat's leader by its recorded life, never its pid alone, and says what became of it. */
  signalLeader(seat: SeatName, signal: string): Result<Delivery, SeatGone>;
  /**
   * Resolves once the kill is issued and, for a scoped seat, its first scope stop has answered.
   *
   * With `episodeLabel`, the seat is killed only if its current generation was spawned under exactly that
   * label. Any other seat, one spawned under another label or none, answers as a seat gone and nothing
   * changes. The check and the kill's issue run in one synchronous turn with no await between them, so a
   * seat that ended and was spawned again under another label since the caller listed it is never the one
   * killed. A seat already being killed answers the same way, since the label is checked before anything
   * that could answer ok. Without it, the seat is killed whichever generation it is.
   *
   * A seat whose leader is this daemon itself is refused (`seatRunsDaemon`), and runs on.
   */
  kill(seat: SeatName, episodeLabel?: string): Promise<Result<void, SeatGone | SeatRunsDaemon>>;
  killEpisode(episode: EpisodeId): Promise<EpisodeStop>;
  /**
   * Resolves once every spawn of this seat that was in flight when it was asked has answered, and
   * says whether there was one. A spawn is in flight from its call to its answer. While it waits on
   * its containment before admission the seat has no record, so a kill alone finds nothing to stop and the
   * seat comes up after it. The wait lasts as long as those spawns do, which their own bounds limit
   * (the survivor scan's timeout), and a spawn asked for later is not waited on.
   */
  awaitSpawns(seat: SeatName): Promise<boolean>;
  /**
   * Removes the row of a seat whose process has exited, which `list` still shows: a natural exit's tombstone, or a
   * dead pane kept on exit. A seat still running or still settling is left as it is. Says whether a row was removed.
   */
  forgetExited(seat: SeatName): boolean;
  list(): readonly SeatSummary[];
  /** The one seat's row of `list`, or undefined for a seat the daemon does not hold. */
  summary(seat: SeatName): SeatSummary | undefined;
  /** Whether the seat's program moved out of the seat's scope into another, so the seat's caps no longer hold it. */
  hasChangedScope(seat: SeatName): boolean;
  /** The scope the seat's program is found in: undefined for a seat in none, and once its program changed scope. */
  programScopeOf(seat: SeatName): ScopeName | undefined;
  /**
   * The pressure on the seat's current generation and what it cost since it began, or undefined for a seat the
   * daemon holds no generation of (`seat-pressure.service.ts`).
   */
  pressure(seat: SeatName): SeatPressure | undefined;
  isAlive(seat: SeatName): boolean;
  /** True while the seat is starting or running: alive, and not being killed. */
  isAttachable(seat: SeatName): boolean;
  /** True while a live seat or a spawn awaiting admission holds this name. */
  isNameHeld(seat: SeatName): boolean;
  isShellSeat(seat: SeatName): boolean;
  /** One seat's facts for `seatInfo`: its state, its process and the program in its foreground, what it keeps. */
  info(seat: SeatName): Promise<SeatInfo | undefined>;
  /** One external PID mapped to this seat only for this bounded observation; it grants no continuing authority. */
  processCheck(input: {
    readonly seat: SeatName;
    readonly pid: number;
    readonly procStart: string;
  }): Promise<SeatProcessCheck | undefined>;
  /** Copies the seat's output to a file from now on, or stops its copy (`logOutput`). */
  logOutput(
    seat: SeatName,
    path: AbsolutePath | undefined,
    options?: OutputLogOptions,
  ): Result<AbsolutePath | undefined, OutputLogRefusal>;
  /** Ends the seat's process and spawns it again from its last spawn, changed only where asked (`respawn`). */
  respawn(seat: SeatName, change: RespawnChange): Promise<Result<SpawnedSeat, RespawnFailure>>;
  /**
   * The executable the seat was launched as, as trust resolved it, so the harness it runs can be told
   * from it. Undefined for a seat the service does not know.
   */
  executableOf(seat: SeatName): AbsolutePath | undefined;
  /** The live generation, without reading its launch data or requiring a caller-supplied label. */
  liveRun(seat: SeatName): EpisodeId | undefined;
  /**
   * The session a message sent to the seat now is sent to, fixed on its row: the pinned episode's, or the one the
   * seat runs or waits for its launcher to register again. Undefined when it has none.
   */
  sessionSentTo(seat: SeatName, pinned: EpisodeId | undefined): EpisodeId | undefined;
  /** A running seat's labeled episode, which an attach client's writes into the seat are attributed to. */
  liveEpisode(seat: SeatName): { readonly episode: EpisodeId; readonly label: string } | undefined;
  /** The seat whose current generation runs in a scope, or undefined for a scope no seat of this daemon runs in. */
  seatOfScope(scope: string): SeatName | undefined;
  /**
   * The daemon's `SeatFleet`, at start: connects to the terminal holder and adopts every seat an
   * earlier daemon left running in it (20-terminal-holder.md section 6.2), and returns them. Without
   * a holder it adopts nothing. A holder that cannot be reached throws.
   */
  takeOver(): Promise<readonly AdoptedSeat[]>;
  /** The daemon's `SeatFleet`. Returns how many episodes were stamped. */
  recoverOpenEpisodes(options: { readonly isPreviousRunGraceful: boolean }): number;
  liveCount(): number;
  /**
   * Refuses new spawns, stamps and stops every seat, and waits for them to settle or the deadline.
   * Then it writes once more every terminal stamp whose write failed. `unsettled` counts the seats
   * that had not settled and the episodes whose stamp is still unwritten, so the daemon withholds
   * the graceful marker while either remains and the next start recovers those episodes.
   *
   * With a terminal holder it hands the seats over instead: it stamps and stops none, sends each
   * one's checkpoint and detaches, so the next daemon takes them over (20-terminal-holder.md section 6.3).
   * With `shouldEndSeats`, at the user manager's stop that stops the holder too, it ends them as with no
   * holder, and then detaches.
   */
  drain(options: SeatDrainOptions): Promise<{ readonly unsettled: number }>;
  /** The daemon's `ForeignScopes` scan: refresh the survivor scopes admission counts against. */
  scanForeignScopes(): Promise<void>;
  /**
   * Answers once a spawn would be admitted (`waitCapacity`): at once when one would be now, else at the first seat
   * transition or survivor scan after which one would be, or at the deadline. The test is admission's own, checked
   * and held in one turn. A hint, not a reservation; a caller whose connection closes is let go.
   */
  waitCapacity(request: CapacityWaitRequest): Promise<CapacityWaitOutcome>;
  /** The quiesce: answers every caller waiting for a slot `quiesced`, now and from now on. */
  endCapacityWaits(): void;
  /**
   * The daemon's `EmergencyStop`: stamps every unsettled seat's open episode, first-stamp-wins. With a
   * terminal holder the seats outlive the crash and the next daemon takes them over, so it stamps none.
   */
  stampLiveSeats(reason: "faultTruncated"): void;
  /**
   * The daemon's `EmergencyStop`: SIGKILLs every leader still running and stops every scope not
   * yet confirmed stopped, without waiting for any of it. With a terminal holder it kills none.
   */
  killAllSeats(): void;
  /**
   * Hears each time a terminal holder that stopped gracefully, and stopped every seat with it, is replaced
   * by a new one: `since` is when this daemon heard it stop (15-fleet-commands.md section 2.5). A holder
   * that crashed, or a reconnect to the same holder, is never heard here, and with the seats in this
   * process nothing is.
   */
  onHolderReturned(listener: HolderReturnListener): void;
  /**
   * Calls the running seat `seat`, by either of its names, `to` from now on (33-session-names.md section 5). Its
   * process keeps the name it was launched under, which stays the seat's key here and an alias that reaches it.
   */
  rename(seat: SeatName, to: SeatName): Result<SeatRenamed, SeatRenameRefusal>;
  /** The seat a name reaches: the launched name of the seat called so, or the name itself. */
  seatOf(name: SeatName): SeatName;
  /** What the seat launched under `seat` is called now. */
  nameOf(seat: SeatName): SeatName;
  /** Every name the seat has been called by since its launch, the one it has now last. */
  namesOf(seat: SeatName): readonly SeatName[];
  /** Whether a seat holds `name`, or a renamed seat answers to it, so no rename may take it. */
  isNameTaken(name: SeatName): boolean;
  /** Recorded exit facts for a seat name or `seat_<episode>` id that is no longer running. */
  exitedFacts(target: string): ExitedSeatFacts | undefined;
}

/**
 * The seat service: runs the seat lifecycle machine and executes its effects through the ports
 * (06-state-machines.md, section 1). Every repository and port call it makes is synchronous except
 * the scope stops, the survivor scans and the launch, so a spawn's admission, launch and bookkeeping
 * run as one failure-handled step while the seat holds its name in `spawning`: a preparation throw
 * rolls back the admission, and a bookkeeping throw after the launch stops this attempt's child
 * before the spawn answers.
 */
export function createSeatService(deps: SeatServiceDeps): SeatService {
  const core = createSeatCore(deps);
  reportUnheldDefaults({ scopes: deps.scopes, defaults: deps.limits.scopeLimits, logger: deps.logger });
  const parts = holdingParts(core);
  return {
    spawn: (request: SpawnRequest, external?: ExternalLaunch) => startSpawn(core, request, { external }),
    isolation: deps.isolation,
    ...isolationControls(core),
    pipes: pipeLaunchesOf(core),
    isPipeSeat: (seat: SeatName) => core.runtimes.get(seat)?.external !== undefined,
    ...seatWrites(core),
    delegateTerminalReplies: (seat: SeatName) => delegateTerminalReplies(core, seat),
    resize: (seat: SeatName, size: GridSize) => resizeSeat(core, { seat, size }),
    signal: (seat: SeatName, signal: SeatSignal) => signalSeat(core, { seat, signal }),
    signalLeader: (seat: SeatName, signal: string) => signalSeatLeader(core, { seat, signal }),
    kill: (seat: SeatName, episodeLabel?: string) => killSeat(core, { seat, episodeLabel }),
    killEpisode: (episode: EpisodeId) => killEpisode(core, episode),
    awaitSpawns: (seat: SeatName) => awaitSpawns(core, seat),
    forgetExited: (seat: SeatName) => forgetExitedSeat(core, seat),
    list: () => listSeats(core),
    summary: (seat: SeatName) => seatSummary(core, seat),
    ...programPlaces(core),
    pressure: (seat: SeatName) => seatPressure(core, seat),
    isAlive: (seat: SeatName) => isSeatAlive(core, seat),
    isAttachable: (seat: SeatName) => isSeatAttachable(core, seat),
    isNameHeld: (seat: SeatName) => isSeatNameHeld(core, seat),
    isShellSeat: (seat: SeatName) => deps.registry.get(seat)?.isShell ?? false,
    info: (seat: SeatName) => seatInfoOf(core, seat),
    processCheck: (input: { readonly seat: SeatName; readonly pid: number; readonly procStart: string }) =>
      checkSeatProcess(core, input),
    logOutput: (seat: SeatName, path: AbsolutePath | undefined, options: OutputLogOptions = {}) =>
      setOutputLog(core, { seat, path, ...options }),
    respawn: (seat: SeatName, change: RespawnChange) => respawnSeat(core, { seat, change }),
    executableOf: (seat: SeatName) => deps.registry.get(seat)?.executable,
    liveRun: (seat: SeatName) => liveRunOf(core, seat),
    sessionSentTo: (seat: SeatName, pinned: EpisodeId | undefined) => sessionSentTo(core, { seat, pinned }),
    liveEpisode: (seat: SeatName) => liveEpisodeOf(core, seat),
    seatOfScope: (scope: string) => seatOfScope(core, scope),
    ...parts,
    recoverOpenEpisodes: (options: { readonly isPreviousRunGraceful: boolean }) =>
      recoverOpenEpisodes(core, options),
    liveCount: () => capacityCount(core).occupied.length,
    scanForeignScopes: () => scanSurvivors(core),
    waitCapacity: (request: CapacityWaitRequest) => waitCapacity(core, request),
    endCapacityWaits: () => endCapacityWaits(core),
    rename: (seat: SeatName, to: SeatName) => renameLiveSeat(core, { seat, to }),
    seatOf: (name: SeatName) => seatKeyOf(core, name),
    nameOf: (seat: SeatName) => seatNameOf(core, seat),
    namesOf: (seat: SeatName) => namesOfSeat(core, seat),
    isNameTaken: (name: SeatName) => isNameTaken(core, name),
    exitedFacts: (target: string) => exitedSeatFacts(core, target),
  };
}
