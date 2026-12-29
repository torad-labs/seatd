import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { classificationOf, type SeatClassification } from "#kernel/seat-classification.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { StoredEpisode } from "./episode.repository.ts";
import { NO_REPLY_FIELDS } from "./episode-extensions.port.ts";
import type { SeatRecord, SpawnRequest } from "./seat.types.ts";
import { killSeat } from "./seat-control.service.ts";
import type { SeatCore, SeatGeneration, SeatRuntime } from "./seat-core.service.ts";
import { dispatch } from "./seat-dispatch.service.ts";
import type { SeatHolding, TakenTerminal } from "./seat-holding.port.ts";
import type { SeatProcess } from "./seat-launcher.port.ts";
import { recordLeader } from "./seat-leader-life.service.ts";
import { restoreSeatNames } from "./seat-names-restore.service.ts";
import { forgetEndedPipeSeatNames } from "./seat-pipe-names.service.ts";
import { noPressure } from "./seat-pressure.service.ts";
import { shownArgvOf } from "./seat-shown-argv.policy.ts";
import { listen } from "./seat-spawn-output.service.ts";
import { readSeatTag, type SeatTag } from "./seat-tag.policy.ts";
import { endUnowned } from "./seat-unowned-end.service.ts";

/*
 * Taking over, at start, the seats an earlier daemon left running in the terminal holder
 * (docs/architecture.md section 6.2). Each terminal's tag names its seat and token, the seat's open
 * episode is found by the seat and the pid, and the seat comes back live through the machine's
 * `adopted` event, which restores its token and rebuilds its screen and starts nothing.
 */

/** The open episode of the seat whose process has this pid, as the run that spawned it recorded it. */
function openEpisodeOf(core: SeatCore, seat: SeatName, pid: number): StoredEpisode | undefined {
  const { episodes } = core.deps;
  for (const open of episodes.listOpen().filter((episode) => episode.seat === seat)) {
    const stored = episodes.get(open.id);
    if (stored?.pid === pid) {
      return stored;
    }
  }
  return undefined;
}

/**
 * A terminal no open episode accounts for: no seat can own it now, so it is released, a hang-up, and its run's scope is
 * then stopped as a seat's stop stops it (`seat-unowned-end.service.ts`), so a program that ignores the hang-up ends too.
 */
function releaseUnowned(
  core: SeatCore,
  taken: TakenTerminal,
  unowned: { readonly seat: SeatName; readonly why: string },
): void {
  core.deps.logger.warn(`a held terminal is released and its scope stopped: ${unowned.why}`, {
    terminal: taken.terminal.id,
    pid: taken.terminal.pid,
  });
  endUnowned(core, { taken, seat: unowned.seat });
}

/**
 * The spawn the seat's launch stands for, so a respawn starts it again; undefined for a tag an earlier release
 * wrote, which kept no launch.
 */
function adoptedClassificationOf(tag: SeatTag, episode: StoredEpisode): SeatClassification {
  return classificationOf({
    kind: tag.launch?.kind ?? episode.kind,
    isEphemeral: tag.launch?.isEphemeral ?? episode.isEphemeral,
    tags: tag.launch?.tags ?? episode.tags,
  });
}

function requestOf(tag: SeatTag, episode: StoredEpisode): SpawnRequest | undefined {
  if (tag.launch === undefined) {
    return undefined;
  }
  const classification = adoptedClassificationOf(tag, episode);
  return {
    ...tag.launch,
    ...classification,
    seat: tag.seat,
    labels: episode.labels,
    episodeLabel: episode.label,
  };
}

/** The diagnostic file the launch named: an isolated seat's is in its resource, any other's in its tag. */
function outputLogOf(core: SeatCore, tag: SeatTag): AbsolutePath | undefined {
  if (tag.isolation !== undefined) {
    return core.deps.isolation?.outputLogOf(tag.isolation.resourceId);
  }
  return tag.launch?.outputLog;
}

/**
 * The diagnostic file the launch named, opened again under the same budget: the bytes already in it count. A
 * file that cannot be opened again leaves the seat without one, and says so, since the seat itself runs on.
 */
function reopenedLog(core: SeatCore, tag: SeatTag): SeatRuntime["outputLog"] {
  const path = outputLogOf(core, tag);
  if (path === undefined) {
    return undefined;
  }
  const opened = core.deps.outputLogs?.open(path, tag.launch?.outputLogMaxBytes);
  if (opened?.ok === true) {
    return opened.value;
  }
  core.deps.logger.warn("an adopted seat's output log could not be opened again; it is no longer written", {
    seat: tag.seat,
    path,
    reason: opened?.error.reason ?? "this daemon writes no output logs",
  });
  return undefined;
}

function runtimeOf(
  core: SeatCore,
  taken: TakenTerminal,
  found: { tag: SeatTag; episode: StoredEpisode },
): SeatRuntime {
  const { tag, episode } = found;
  return {
    launched: {
      shownArgv: shownArgvOf(tag.isolation?.argv ?? [tag.executable, ...tag.args], tag.launch?.session),
      startedAt: taken.terminal.spawnedAt,
    },
    process: taken.process,
    token: tag.token || undefined,
    extensionFields: NO_REPLY_FIELDS,
    isScreenOpen: false,
    isFeeding: false,
    stopTimer: undefined,
    pendingStop: undefined,
    labels: episode.labels,
    classification: adoptedClassificationOf(tag, episode),
    replay: taken.terminal.replay,
    checkpointedRevision: undefined,
    request: requestOf(tag, episode),
    workDir: tag.cwd,
    isRetainedOnExit: tag.launch?.shouldRemainOnExit === true,
    outputLog: reopenedLog(core, tag),
    pressure: noPressure(),
  };
}

/** The episode's provider is the executable trust resolved for the spawn; the tag's launch is the fallback. */
function executableOf(tag: SeatTag, episode: StoredEpisode): SeatRecord["executable"] {
  const provider = parseAbsolutePath(episode.provider);
  if (provider.ok) {
    return provider.value;
  }
  return tag.executable;
}

/** Registers the seat as it stood, then lets the machine bring it back live, then listens to it. */
function adoptSeat(
  core: SeatCore,
  taken: TakenTerminal,
  found: { tag: SeatTag; episode: StoredEpisode },
): void {
  const { tag, episode } = found;
  const { deps } = core;
  const { seat } = tag;
  const runtime = runtimeOf(core, taken, found);
  const record: SeatRecord = {
    seat,
    state: { kind: "absent", seat },
    executable: executableOf(tag, episode),
    isShell: tag.isShell,
    pid: taken.terminal.pid,
    episode: episode.id,
    run: episode.startedAt,
    episodeLabel: episode.label,
    isKillRequested: false,
  };
  const generation: SeatGeneration = { core, seat, runtime };
  recordLeader(generation, taken.terminal.pid);
  core.runtimes.set(seat, runtime);
  deps.registry.put(record);
  // The new generation exists for events before anything of it can be heard, as a spawn's does.
  deps.notices.started(seat);
  const ageMs = Math.max(0, deps.clock.now() - taken.terminal.spawnedAt);
  dispatch(generation, {
    kind: "adopted",
    isIsolated: tag.isolation !== undefined,
    pid: taken.terminal.pid,
    scope: episode.scope,
    spawnedAt: deps.clock.monotonicMs() - ageMs,
    scopeStops: deps.limits.scopeStops,
  });
  // The screen was rebuilt from the replay, so what the terminal read since is fed after it, and an
  // exit that came while no daemon was connected reaches the machine through the ordinary path.
  listen(generation, taken.process);
}

/** Adopts one terminal, or says why not and leaves it held or releases it. Returns the seat it adopted. */
function adoptTerminal(core: SeatCore, holding: SeatHolding, taken: TakenTerminal): AdoptedSeat | undefined {
  const { logger, registry } = core.deps;
  const tag = readSeatTag(taken.terminal.tag);
  if (!tag.ok) {
    core.deps.isolation?.unrecognized(taken.process.holderInstance, taken.terminal.id);
    // A record no reader understands is kept as written and reported (docs/agent-integration.md section 3.3).
    logger.warn("a held terminal's tag cannot be read; it is left held, untouched", {
      terminal: taken.terminal.id,
      pid: taken.terminal.pid,
      reason: tag.error,
    });
    holding.leave(taken.process);
    return undefined;
  }
  const { seat } = tag.value;
  const episode = openEpisodeOf(core, seat, taken.terminal.pid);
  const accepted = core.deps.isolation?.adopt({
    identity: tag.value.isolation,
    holderInstance: taken.process.holderInstance,
    seat,
    terminal: taken.terminal.id,
    episodeId: episode?.id,
    scope: episode?.scope,
    cwd: tag.value.cwd,
    isDuplicate: registry.get(seat) !== undefined,
  });
  if (accepted === false || (tag.value.isolation !== undefined && accepted !== true)) {
    logger.warn("unverified isolated terminal left held", { terminal: taken.terminal.id });
    holding.leave(taken.process);
    return;
  }
  if (registry.get(seat) !== undefined) {
    releaseUnowned(core, taken, { seat, why: `seat ${seat} is already held by another terminal` });
    return undefined;
  }
  if (episode === undefined) {
    const { recoveryAttempt } = tag.value;
    if (recoveryAttempt !== undefined && core.deps.isRecoveryCancelled?.(seat, recoveryAttempt) === true) {
      taken.process.signal("SIGKILL");
    }
    releaseUnowned(core, taken, {
      seat,
      why: `seat ${seat} has no open episode for pid ${taken.terminal.pid}`,
    });
    return undefined;
  }
  adoptSeat(core, taken, { tag: tag.value, episode });
  return { seat, episode: episode.id, process: taken.process, tag: tag.value };
}

/** Replays cancellation only for the exact automatic launch the holder kept, before the socket serves. */
async function cancelInterruptedRecovery(core: SeatCore, adopted: AdoptedSeat): Promise<void> {
  const { recoveryAttempt } = adopted.tag;
  if (
    recoveryAttempt === undefined ||
    core.deps.isRecoveryCancelled?.(adopted.seat, recoveryAttempt) !== true
  ) {
    return;
  }
  core.deps.logger.info("ending a cancelled automatic restoration taken over from the holder", {
    seat: adopted.seat,
    episode: adopted.episode,
  });
  await killSeat(core, { seat: adopted.seat, episodeLabel: undefined });
}

/** A seat this daemon adopted: its episode, the process it drives, and the launch its tag carried. */
export interface AdoptedSeat {
  readonly seat: SeatName;
  readonly episode: EpisodeId;
  readonly process: SeatProcess;
  readonly tag: SeatTag;
}

/**
 * Connects to the holder and adopts every seat it holds, before recovery runs and before the socket
 * serves. A holder that cannot be reached throws, since a daemon that holds no terminals runs no seat.
 * Without a holder it adopts nothing.
 */
export async function takeOverSeats(core: SeatCore): Promise<readonly AdoptedSeat[]> {
  const { holding, logger } = core.deps;
  if (holding === undefined) {
    restoreSeatNames(core);
    await forgetEndedPipeSeatNames(core);
    return [];
  }
  const taken = await holding.takeOver();
  if (!taken.ok) {
    throw new Error(`the terminal holder could not be reached: ${taken.error.reason}`);
  }
  const adopted: AdoptedSeat[] = [];
  for (const terminal of taken.value) {
    const seat = adoptTerminal(core, holding, terminal);
    if (seat !== undefined) {
      adopted.push(seat);
    }
  }
  // A seat renamed under an earlier daemon is called by its new name again before anything can address it.
  restoreSeatNames(core);
  await forgetEndedPipeSeatNames(core);
  await Promise.all(adopted.map((seat) => cancelInterruptedRecovery(core, seat)));
  await core.deps.cleanupCancelledRecoveryScopes?.();
  logger.info("took over the seats the terminal holder held", {
    held: taken.value.length,
    adopted: adopted.length,
  });
  return adopted;
}
