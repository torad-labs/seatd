import type { EpisodeId } from "#kernel/episode-id.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatCore } from "./seat-core.service.ts";
import { isNameTaken } from "./seat-names.service.ts";

/*
 * A renamed pipe seat across a restart of the daemon (32-pipe-seats.md section 4, 33-session-names.md section 5). No
 * terminal holder hands a pipe seat to the next daemon: its caller keeps the process and registers it again under the
 * name it was launched under, and the next daemon opens a new episode that continues the process's. The rename
 * stored for the process waits for that registration, and the seat is called by its new name again from it.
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
