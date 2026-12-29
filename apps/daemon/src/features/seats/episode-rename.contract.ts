import { expect, test } from "bun:test";
import { seatNamed } from "#kernel/_seat-names.ts";
import { episodeIdOf } from "#kernel/episode-id.ts";
import { NO_LABELS } from "#kernel/label-map.ts";
import type { EpisodeRepository } from "./episode.repository.ts";

/*
 * A renamed seat's episode, as every episode repository records it once its process ended: under the name the seat is
 * called by, so a drain's resume and a reboot's find it there.
 */

const DRAIN_AT = 2000;
const NEVER_OPENED_ROW = 999;
const SEAT_PID = 4242;
const STARTED_AT = 1000;

/** The rename half of the episode repository's contract, which `runEpisodeRepositoryContract` runs. */
export function renameTests(create: () => EpisodeRepository): void {
  test("a renamed seat's ended episode is recorded under its new name, so a drain's resume finds it there", () => {
    const repository = create();
    const ran = repository.open({
      seat: seatNamed("lab-1"),
      label: undefined,
      provider: "/usr/bin/claude",
      pid: SEAT_PID,
      scope: undefined,
      startedAt: STARTED_AT,
      labels: NO_LABELS,
    });
    repository.stampTerminal(ran, {
      reason: "daemonShutdown",
      at: DRAIN_AT,
      exit: undefined,
      cause: undefined,
    });
    repository.renameSeat(ran, seatNamed("seatd-dev-composer"));
    expect(repository.get(ran)?.seat).toBe(seatNamed("seatd-dev-composer"));
    expect(repository.listShutDownSince(DRAIN_AT)).toEqual([seatNamed("seatd-dev-composer")]);
    expect(repository.latestOf(seatNamed("seatd-dev-composer"))?.terminal?.reason).toBe("daemonShutdown");
    expect(repository.latestOf(seatNamed("lab-1"))).toBeUndefined();
    repository.renameSeat(episodeIdOf(NEVER_OPENED_ROW), seatNamed("ghost"));
    expect(repository.get(episodeIdOf(NEVER_OPENED_ROW))).toBeUndefined();
  });
}
