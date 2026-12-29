import { createDeclarationRepositorySqlite } from "#adapters/sqlite/declaration.sqlite.ts";
import { createSeatNameRepositorySqlite } from "#adapters/sqlite/seat-name.sqlite.ts";
import { openSeatdDatabase } from "#adapters/sqlite/seatd-database.ts";
import type { DeclarationRepository } from "#features/declarations/declaration.repository.ts";
import type { DeclarationRead, StoredDeclaration } from "#features/declarations/declaration.types.ts";
import type { SeatNameFold } from "#features/seats/seat.service.ts";
import { seatNamed } from "#kernel/_seat-names.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { createSeatWorld, exitsHeard, type SeatWorld, spawnRequest, until } from "./_seat-world.ts";
import { type DaemonConnection, openDaemonConnection, seatStoresOver } from "./_seatd-file.ts";
import { foldRenamedSeat } from "./seat-renames.ts";

/*
 * A daemon over `seatd.db` on disk for the rename tests: the seat service, its stored renames and the root's fold onto
 * the declarations, on one connection, and what a daemon started next over the file reads of them.
 */

const LAUNCHED = seatNamed("lab-1");
const RENAMED = seatNamed("seatd-dev-composer");
const DECLARED_AT = 1000;

function declarationOf(seat: SeatName): StoredDeclaration {
  return {
    seat,
    provider: "claude",
    workDir: "/home/m/lab",
    model: undefined,
    effort: "high",
    extraArgs: [],
    harnessSessionId: undefined,
    endpoint: undefined,
    declaredAt: DECLARED_AT,
    updatedAt: DECLARED_AT,
  };
}

function seatOfRead(read: DeclarationRead): SeatName {
  if (read.ok) {
    return read.value.seat;
  }
  return read.error.seat;
}

/** The seats `seatd.db` declares, as a daemon started over the file next reads them. */
function declaredAfterRestart(path: string): SeatName[] {
  using next = openSeatdDatabase({ path });
  return createDeclarationRepositorySqlite({ database: next.database }).list().map(seatOfRead);
}

/** The renames `seatd.db` keeps, as a daemon started over the file next reads them. */
function renamesAfterRestart(path: string): [SeatName, SeatName][] {
  using next = openSeatdDatabase({ path });
  return createSeatNameRepositorySqlite(next.database)
    .list()
    .map((entry) => [entry.seat, entry.name]);
}

interface Daemon {
  readonly seatd: DaemonConnection;
  readonly world: SeatWorld;
  readonly declarations: DeclarationRepository;
}

/** A daemon over the file's connection: the seat service's stores, its stored renames, and the root's fold. */
function daemonOn(seatd: DaemonConnection): Daemon {
  const declarations = createDeclarationRepositorySqlite({ database: seatd.database });
  const world: SeatWorld = createSeatWorld({
    stores: seatStoresOver(seatd),
    seatNames: createSeatNameRepositorySqlite(seatd.database),
    onNameFolded: (fold: SeatNameFold): void => {
      foldRenamedSeat(
        { declarations, episodes: world.episodes, logger: world.logger, now: () => world.clock.now() },
        fold,
      );
    },
  });
  return { seatd, world, declarations };
}

/** A daemon started over the file, its connection closed with `stack`. */
function daemonOver(path: string, stack: DisposableStack): Daemon {
  return daemonOn(openDaemonConnection(path, stack));
}

/** `lab-1` declared, with `env` if given, spawned and renamed while it runs. Answers its episode. */
async function renamedRunning(daemon: Daemon, env?: Readonly<Record<string, string>>): Promise<EpisodeId> {
  daemon.declarations.put({ ...declarationOf(LAUNCHED), env });
  const spawned = await daemon.world.spawned(spawnRequest("lab-1"));
  const renamed = daemon.world.seats.rename(LAUNCHED, RENAMED);
  if (!renamed.ok || spawned.episode === undefined) {
    throw new Error("the running seat was not renamed");
  }
  return spawned.episode;
}

/** The seat's process ends, and the exit is published. */
async function processEnds(daemon: Daemon): Promise<void> {
  const watched = daemon.world.watch(LAUNCHED);
  daemon.world.launcher.processes.at(-1)?.exit({ code: 0, signal: undefined });
  await until(() => exitsHeard(watched).length === 1);
}

export type { Daemon };
export {
  daemonOver,
  declarationOf,
  declaredAfterRestart,
  LAUNCHED,
  processEnds,
  RENAMED,
  renamedRunning,
  renamesAfterRestart,
};
