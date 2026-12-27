import type { SeatCore } from "./seat-core.service.ts";
import type { StoredSeatName } from "./seat-name.repository.ts";
import { isNameTaken, releaseSeatName } from "./seat-names.service.ts";
import { isSeatAlive } from "./seat-queries.service.ts";

/*
 * The renames a daemon before this one stored, taken up once the terminal holder's seats are adopted
 * (docs/architecture.md section 5).
 */

/**
 * Whether a later episode ran under the name the stored rename's seat was launched under: its record runs another, or
 * the episodes name a newer one. The rename was of an episode that is over and whose fold the store refused, and the
 * name, with what it is declared as, is the newer episode's, so folding it would move a seat that runs under it.
 */
function isOutlived(core: SeatCore, entry: StoredSeatName): boolean {
  const running = core.deps.registry.get(entry.seat)?.episode;
  if (running !== undefined && running !== entry.episode) {
    return true;
  }
  const latest = core.deps.episodes.latestOf(entry.seat);
  return latest !== undefined && latest.id !== entry.episode;
}

/** Drops a stored rename a later episode outlived, without folding it; a store that refuses keeps it for the next. */
function dropOutlived(core: SeatCore, entry: StoredSeatName): void {
  try {
    core.deps.seatNames?.remove(entry.seat);
    core.deps.logger.info("a stored rename a later episode outlived was dropped unfolded", {
      seat: entry.seat,
      name: entry.name,
    });
  } catch (dropError) {
    core.deps.logger.warn("a stored rename a later episode outlived could not be dropped", {
      seat: entry.seat,
      name: entry.name,
      error: dropError,
    });
  }
}

/** Calls a seat whose renamed episode still runs by its new name again, and folds one whose process ended. */
function takeUp(core: SeatCore, entry: StoredSeatName): void {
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

/**
 * The renames a daemon before this one made: a seat whose episode still runs is called by its new name again, and one
 * whose process ended meanwhile folds. A rename a later episode under the launched name outlived is dropped, never
 * folded. A pipe seat's waits for its caller (`resumePipeSeatName`).
 */
export function restoreSeatNames(core: SeatCore): void {
  const stored = core.deps.seatNames?.list() ?? [];
  // No holder hands on a pipe seat: its rename waits for its caller to register the process again.
  for (const entry of stored.filter((kept) => !kept.isPipe)) {
    if (isOutlived(core, entry)) {
      dropOutlived(core, entry);
    } else {
      takeUp(core, entry);
    }
  }
}
