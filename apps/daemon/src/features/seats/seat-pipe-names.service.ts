import type { EpisodeId } from "#kernel/episode-id.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatCore } from "./seat-core.service.ts";
import { isNameTaken } from "./seat-names.service.ts";
import { isLeaderThere } from "./seat-pipe-leader.service.ts";

/*
 * A renamed pipe seat across a restart of the daemon. No
 * terminal holder hands a pipe seat to the next daemon: its caller keeps the process and registers it again under the
 * name it was launched under, and the next daemon opens a new episode that continues the process's. The rename
 * stored for the process waits for that registration, and the seat is called by its new name again from it. Once the
 * process has ended, no registration can take it up, and the rename goes.
 */

/** Whether the episode a seat opens, continuing the process of `pipeOrigin`, continues the stored episode's process. */
function continues(core: SeatCore, stored: EpisodeId, pipeOrigin: EpisodeId | undefined): boolean {
  if (pipeOrigin === undefined) {
    return false;
  }
  return (core.deps.episodes.get(stored)?.pipeOrigin ?? stored) === pipeOrigin;
}

/**
 * The seat launched under `seat` opened `episode`. A pipe seat's rename stored for that name is taken up again when
 * the episode continues the renamed process and no other seat holds the name meanwhile; otherwise it is a process
 * gone or a name taken, and the rename goes.
 */
export function resumePipeSeatName(
  core: SeatCore,
  opened: {
    readonly seat: SeatName;
    readonly episode: EpisodeId;
    readonly pipeOrigin: EpisodeId | undefined;
  },
): void {
  const { seat, episode, pipeOrigin } = opened;
  const names = core.deps.seatNames;
  const stored = names?.list().find((entry) => entry.isPipe && entry.seat === seat);
  if (names === undefined || stored === undefined) {
    return;
  }
  const { name } = stored;
  if (!continues(core, stored.episode, pipeOrigin) || isNameTaken(core, name)) {
    names.remove(seat);
    core.deps.logger.info("a pipe seat's caller registered it without its rename", { seat, name });
    return;
  }
  core.callings.set(seat, { name, episode, earlier: [seat], isFolded: false });
  core.keysByName.set(name, seat);
  names.put({ ...stored, episode });
  core.deps.logger.info("a pipe seat registered again is called by its new name again", { seat, name });
}

/**
 * At the daemon's start, before any caller can register a process again: the pipe seats' renames stored for a process
 * that no longer runs as the seat's. A registration again must find the process there by the same reading
 * (`isLeaderThere`), so such a rename could never be taken up.
 */
export async function forgetEndedPipeSeatNames(core: SeatCore): Promise<void> {
  const names = core.deps.seatNames;
  if (names === undefined) {
    return;
  }
  const { membership, pids, episodes, logger } = core.deps;
  const stored = names.list().filter((entry) => entry.isPipe);
  const runs = await Promise.all(
    stored.map(async (entry) => {
      const episode = episodes.get(entry.episode);
      if (episode === undefined) {
        return false;
      }
      return await isLeaderThere({ membership, pids }, episode);
    }),
  );
  for (const [index, entry] of stored.entries()) {
    if (runs[index] !== true) {
      core.deps.storage.transaction(() => {
        names.remove(entry.seat);
        core.deps.onNameFolded?.({ seat: entry.seat, name: entry.name, episode: entry.episode });
      });
      logger.info("a pipe seat's rename went with its process", { seat: entry.seat, name: entry.name });
    }
  }
}
