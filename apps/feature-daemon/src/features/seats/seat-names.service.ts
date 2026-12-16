import type { EpisodeId } from "#kernel/episode-id.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { parseSeatId } from "#kernel/seat-id.ts";
import {
  type NewSeatNameRefusal,
  newSeatNameRefusal,
  parseSeatName,
  type SeatName,
} from "#kernel/seat-name.ts";
import { appendJournal, type SeatCore } from "./seat-core.service.ts";
import { isSeatAlive } from "./seat-queries.service.ts";

/*
 * A seat's name while its process runs (33-session-names.md section 5). A process cannot be given a new
 * environment, so the name it was launched under, the one its `SEATD_SEAT` carries, stays the seat's key for its
 * whole life: every part of the daemon, its screen, its events, its token and its transcript, keeps it by that name,
 * and the name stays an alias that reaches the seat. A rename gives the seat the name it is called by: `list`,
 * `whoami` and a caller that names it read and use the new one. When the process ends, what the seat is declared as
 * moves to the new name (a fold, which composition carries out), and every later episode runs under it.
 */

function forget(core: SeatCore, seat: SeatName): void {
  const calling = core.callings.get(seat);
  if (calling !== undefined && core.keysByName.get(calling.name) === seat) {
    core.keysByName.delete(calling.name);
  }
  core.callings.delete(seat);
}

function refusalOf(
  core: SeatCore,
  rename: { readonly seat: SeatName; readonly to: SeatName },
): SeatRenameRefusal | undefined {
  const { seat, to } = rename;
  const record = core.deps.registry.get(seat);
  if (record === undefined) {
    return { kind: "seatGone", seat };
  }
  if (record.state.kind !== "live" || record.isKillRequested || record.episode === undefined) {
    return { kind: "notRunning", seat, state: record.state.kind };
  }
  if (
    core.runtimes.get(seat)?.request?.isolation !== undefined &&
    core.deps.isolation?.declared(to) === true
  ) {
    return { kind: "nameTaken", name: to };
  }
  const refusal = newSeatNameRefusal(to, core.deps.limits.nameMaxBytes);
  if (refusal !== undefined) {
    return { kind: "nameRefused", refusal };
  }
  if (to !== seat && isNameTaken(core, to) && core.keysByName.get(to) !== seat) {
    return { kind: "nameTaken", name: to };
  }
  return undefined;
}

/**
 * The running pipe seat the Claude Desktop session `id` started (32-pipe-seats.md section 3), read from the seats'
 * own launches, so it is gone with the seat and comes back with an adoption that names it again. When Desktop started
 * a newer process for the session while an older one still runs, the newer one is the one it talks to.
 */
function seatStartedBy(core: SeatCore, id: string): SeatName | undefined {
  let started: SeatName | undefined;
  for (const [seat, runtime] of core.runtimes) {
    if (runtime.external?.hostSession === id && isSeatAlive(core, seat)) {
      started = seat;
    }
  }
  return started;
}

function unmappedSeatKey(fallback: SeatName): SeatName {
  const parsed = parseSeatName("/");
  if (parsed.ok) {
    return parsed.value;
  }
  return fallback;
}

function directSeatKeyOf(core: SeatCore, name: SeatName): SeatName | undefined {
  const renamed = core.keysByName.get(name);
  if (renamed !== undefined) {
    return renamed;
  }
  if (core.deps.registry.get(name) !== undefined) {
    return name;
  }
  return undefined;
}

/**
 * The seat tracked for `episodeId`: directly in the registry while its generation is live or retained, or by matching
 * a continuous pipe seat's recorded adoption across a daemon restart (32-pipe-seats.md section 4).
 */
export function seatOfEpisodeId(core: SeatCore, episodeId: EpisodeId): SeatName | undefined {
  const direct = core.deps.registry.live().find((record) => record.episode === episodeId);
  if (direct !== undefined) {
    return direct.seat;
  }
  const stored = core.deps.episodes.get(episodeId);
  if (stored === undefined) {
    return undefined;
  }
  const current = core.deps.registry.get(stored.seat);
  const isContinuousPipe =
    current?.episode !== undefined &&
    core.runtimes.get(current.seat)?.external !== undefined &&
    isSeatAlive(core, current.seat) &&
    stored.terminal?.reason === "faultTruncated" &&
    core.deps.episodes.get(current.episode)?.pipeOrigin === (stored.pipeOrigin ?? stored.id);
  if (isContinuousPipe) {
    return current.seat;
  }
  return undefined;
}

/** Why a seat was not renamed. */
export type SeatRenameRefusal =
  | { readonly kind: "seatGone"; readonly seat: SeatName }
  /** The seat is starting, ending or ended: only a running process is renamed while it runs. */
  | { readonly kind: "notRunning"; readonly seat: SeatName; readonly state: string }
  | { readonly kind: "nameTaken"; readonly name: SeatName }
  | { readonly kind: "nameRefused"; readonly refusal: NewSeatNameRefusal };

/** A rename that took: the seat's launched name, the name it had, and the one it has now. */
export interface SeatRenamed {
  readonly seat: SeatName;
  readonly from: SeatName;
  readonly to: SeatName;
}

export function hasAmbiguousSeatId(core: SeatCore, name: SeatName): boolean {
  const direct = directSeatKeyOf(core, name);
  const episodeId = parseSeatId(name);
  if (direct === undefined || episodeId === undefined) {
    return false;
  }
  const byEpisode = seatOfEpisodeId(core, episodeId);
  return byEpisode !== undefined && direct !== byEpisode;
}

/**
 * The seat a name reaches: the one called so, or the one launched under it, or `seat_<episode>`, or, for a name no
 * seat has, the running pipe seat the Claude Desktop session of that id started; refuses ambiguous legacy collisions.
 */
export function seatKeyOf(core: SeatCore, name: SeatName): SeatName {
  if (hasAmbiguousSeatId(core, name)) {
    return unmappedSeatKey(name);
  }
  const direct = directSeatKeyOf(core, name);
  if (direct !== undefined) {
    return direct;
  }
  const episodeId = parseSeatId(name);
  if (episodeId !== undefined) {
    const byEpisode = seatOfEpisodeId(core, episodeId);
    if (byEpisode !== undefined) {
      return byEpisode;
    }
  }
  return seatStartedBy(core, name) ?? name;
}

/** What the seat launched under `seat` is called now. */
export function seatNameOf(core: SeatCore, seat: SeatName): SeatName {
  return core.callings.get(seat)?.name ?? seat;
}

/** Every name the seat launched under `seat` has been called by in this daemon's life, the current one included. */
export function namesOfSeat(core: SeatCore, seat: SeatName): readonly SeatName[] {
  const calling = core.callings.get(seat);
  if (calling === undefined) {
    return [seat];
  }
  return [...new Set([...calling.earlier, calling.name])];
}

/** Whether a seat launched under another name is called `name` and still has its record. */
export function isCalledByAnotherSeat(core: SeatCore, name: SeatName): boolean {
  const seat = core.keysByName.get(name);
  return seat !== undefined && seat !== name && core.deps.registry.get(seat) !== undefined;
}

/** Whether a new seat, or a rename, may not take `name`: a seat holds it, or a renamed seat answers to it. */
export function isNameTaken(core: SeatCore, name: SeatName): boolean {
  return (
    core.deps.registry.get(name) !== undefined ||
    core.spawnsInFlight.has(name) ||
    isCalledByAnotherSeat(core, name)
  );
}

/**
 * Calls the running seat named `seat`, by either of its names, `to` from now on. Its process keeps the name it was
 * launched under, which still reaches it; a rename back to that name ends the alias. A pipe seat's rename is kept for
 * its caller's registration of the same process again (`seat-pipe-names.service.ts`). Refused for a seat that is not
 * running steadily, and a name another seat holds or answers to, or no new seat may have. A rename the store refuses
 * throws, and the seat keeps the name it had, in memory and in the store.
 */
export function renameLiveSeat(
  core: SeatCore,
  rename: { readonly seat: SeatName; readonly to: SeatName },
): Result<SeatRenamed, SeatRenameRefusal> {
  const seat = seatKeyOf(core, rename.seat);
  const { to } = rename;
  const refusal = refusalOf(core, { seat, to });
  if (refusal !== undefined) {
    return err(refusal);
  }
  const from = seatNameOf(core, seat);
  const episode = core.deps.registry.get(seat)?.episode;
  if (episode === undefined || from === to) {
    return ok({ seat, from, to });
  }
  const earlier = namesOfSeat(core, seat);
  const isPipe = core.runtimes.get(seat)?.external !== undefined;
  const identity = core.runtimes.get(seat)?.request?.isolation;
  // Stored first, with its journal line, in one transaction: a write the store refuses throws before the seat is
  // called anything new, so memory and the store keep the name it had.
  core.deps.storage.transaction(() => {
    if (to === seat) {
      core.deps.seatNames?.remove(seat);
    } else {
      core.deps.seatNames?.put({ seat, name: to, episode, isPipe });
    }
    if (identity !== undefined) {
      core.deps.isolation?.rename(identity.resourceId, to);
    }
    appendJournal(core, "seat_renamed", { seat, episode, body: { from, to } });
  });
  forget(core, seat);
  if (to !== seat) {
    core.callings.set(seat, { name: to, episode, earlier: [...earlier], isFolded: false });
    core.keysByName.set(to, seat);
  }
  core.deps.logger.info("a seat was renamed while its process runs", { seat, from, to });
  return ok({ seat, from, to });
}

/**
 * The seat's process ended, so what it is declared as moves to the name it is called by, and every later episode
 * runs under that name. The move and the stored rename's removal land together or not at all. The alias stays while
 * the seat's record does, so its kept screen still reads by either name.
 */
export function foldSeatName(core: SeatCore, seat: SeatName): void {
  const calling = core.callings.get(seat);
  if (calling === undefined || calling.isFolded) {
    return;
  }
  calling.isFolded = true;
  const fold = { seat, name: calling.name, episode: calling.episode };
  // The stored rename goes with the fold, in one transaction: a fold the store refuses keeps the rename, so the next
  // daemon folds it, and never ends the seat's exit early, so the seat still settles and its waiters hear.
  try {
    core.deps.storage.transaction(() => {
      core.deps.seatNames?.remove(seat);
      core.deps.onNameFolded?.(fold);
    });
  } catch (foldError) {
    core.deps.logger.warn(
      "a renamed seat could not move to its new name; its rename is kept for the next daemon",
      {
        seat,
        name: calling.name,
        error: foldError,
      },
    );
  }
}

/** The seat's record is gone, and the names it answered to are free. */
export function releaseSeatName(core: SeatCore, seat: SeatName): void {
  foldSeatName(core, seat);
  forget(core, seat);
}

/**
 * Before a spawn under `name`: a seat renamed to it whose process ended is reaped by the caller first, so the new
 * episode runs under the new name rather than beside the old record. Answers that seat's launched name, or none.
 */
export function endedSeatCalled(core: SeatCore, name: SeatName): SeatName | undefined {
  const seat = core.keysByName.get(name);
  if (seat === undefined || seat === name || isSeatAlive(core, seat)) {
    return undefined;
  }
  return seat;
}

/**
 * The renames a daemon before this one made, taken up once the terminal holder's seats are adopted: a seat whose
 * episode still runs is called by its new name again, and one whose process ended meanwhile folds. A pipe seat's
 * waits for its caller (`resumePipeSeatName`).
 */
export function restoreSeatNames(core: SeatCore): void {
  const stored = core.deps.seatNames?.list() ?? [];
  // No holder hands on a pipe seat: its rename waits for its caller to register the process again.
  for (const entry of stored.filter((kept) => !kept.isPipe)) {
    core.callings.set(entry.seat, {
      name: entry.name,
      episode: entry.episode,
      earlier: [entry.seat],
      isFolded: false,
    });
    const record = core.deps.registry.get(entry.seat);
    const isRunning = record?.episode === entry.episode && isSeatAlive(core, entry.seat);
    if (isRunning && !isNameTaken(core, entry.name)) {
      core.keysByName.set(entry.name, entry.seat);
    } else {
      releaseSeatName(core, entry.seat);
    }
  }
}
