import { sealDatabaseCompanions, sealDatabaseFile } from "#adapters/host-files/database-files.adapter.ts";
import { createDaemonRunRepositorySqlite } from "#adapters/sqlite/daemon-run.sqlite.ts";
import { createDeclarationRepositorySqlite } from "#adapters/sqlite/declaration.sqlite.ts";
import { createDeliveryRepositorySqlite } from "#adapters/sqlite/delivery.sqlite.ts";
import { createDoneRepositorySqlite } from "#adapters/sqlite/done.sqlite.ts";
import { createEpisodeRepositorySqlite } from "#adapters/sqlite/episode.sqlite.ts";
import { createJournalRepositorySqlite } from "#adapters/sqlite/journal.sqlite.ts";
import { sqliteLaunchers } from "#adapters/sqlite/launcher.sqlite.ts";
import { sqliteResources } from "#adapters/sqlite/seat-isolation.sqlite.ts";
import { createSeatNameRepositorySqlite } from "#adapters/sqlite/seat-name.sqlite.ts";
import { createSeatRecoveryRepositorySqlite } from "#adapters/sqlite/seat-recovery.sqlite.ts";
import { createSeatStorageSqlite } from "#adapters/sqlite/seat-storage.sqlite.ts";
import { openSeatdDatabase, type SeatdDatabase } from "#adapters/sqlite/seatd-database.ts";
import { createSessionBindingRepositorySqlite } from "#adapters/sqlite/session-binding.sqlite.ts";
import { createTurnInboxRepositorySqlite } from "#adapters/sqlite/turn-inbox.sqlite.ts";
import { createWorkspaceRepositorySqlite } from "#adapters/sqlite/workspace.sqlite.ts";
import { createDaemonRunRepositoryMemory } from "#features/daemon/daemon-run.repository.memory.ts";
import type { DaemonRun, DaemonRunId, DaemonRunRepository } from "#features/daemon/daemon-run.repository.ts";
import { createSeatRecoveryRepositoryMemory } from "#features/daemon/seat-recovery.repository.memory.ts";
import type { SeatRecoveryRepository } from "#features/daemon/seat-recovery.repository.ts";
import { createDeclarationRepositoryMemory } from "#features/declarations/declaration.repository.memory.ts";
import type { DeclarationRepository } from "#features/declarations/declaration.repository.ts";
import { createDoneRepositoryMemory } from "#features/done/done.repository.memory.ts";
import type { DoneRepository } from "#features/done/done.repository.ts";
import { createDeliveryRepositoryMemory } from "#features/messaging/delivery.repository.memory.ts";
import type { DeliveryRepository } from "#features/messaging/delivery.repository.ts";
import { createTurnInboxRepositoryMemory } from "#features/messaging/turn-inbox.repository.memory.ts";
import type { TurnInboxRepository } from "#features/messaging/turn-inbox.repository.ts";
import { createEpisodeRepositoryMemory } from "#features/seats/episode.repository.memory.ts";
import type { EpisodeRepository } from "#features/seats/episode.repository.ts";
import { memoryResources } from "#features/seats/seat-isolation.repository.memory.ts";
import type { ResourceRepository } from "#features/seats/seat-isolation.repository.ts";
import { createSeatNameRepositoryMemory } from "#features/seats/seat-name.repository.memory.ts";
import type { SeatNameRepository } from "#features/seats/seat-name.repository.ts";
import { createSeatStorageMemory } from "#features/seats/seat-storage.memory.ts";
import type { SeatStorage } from "#features/seats/seat-storage.port.ts";
import { createSessionBindingRepositoryMemory } from "#features/sessions/session-binding.repository.memory.ts";
import type { SessionBindingRepository } from "#features/sessions/session-binding.repository.ts";
import { createWorkspaceRepositoryMemory } from "#features/workspaces/workspace.repository.memory.ts";
import type { WorkspaceRepository } from "#features/workspaces/workspace.repository.ts";
import type { AbsolutePath } from "#kernel/absolute-path.ts";
import { createJournalRepositoryMemory } from "#kernel/journal.repository.memory.ts";
import type { JournalRepository } from "#kernel/journal.repository.ts";
import type { LauncherBinding, LauncherRepository } from "#kernel/launcher.repository.ts";
import type { Logger } from "#kernel/logger.port.ts";
import { adoptStep } from "./disposal-steps.ts";

/** What SQLite takes in place of a file path to keep a database in process memory, as a test root opens it. */
const IN_MEMORY_DATABASE = ":memory:";

/** The run the daemon service recorded, once it has: the episode repository reads it at each open. */
interface StartedRun {
  id: DaemonRunId | undefined;
}

/**
 * The episode repository reads its daemon run at each open. The daemon service records the run
 * during recovery, after every repository exists, so the runs repository is wrapped to capture
 * the id it starts.
 */
function capturingRun(inner: DaemonRunRepository, run: StartedRun): DaemonRunRepository {
  return {
    start: (at: number, pid: number, options: { readonly bootId?: string | undefined } = {}): DaemonRunId => {
      const id = inner.start(at, pid, options);
      run.id = id;
      return id;
    },
    endGracefully: (id: DaemonRunId, at: number): void => inner.endGracefully(id, at),
    recordUserManagerStop: (id: DaemonRunId, at: number): void => inner.recordUserManagerStop(id, at),
    previous: (): DaemonRun | undefined => inner.previous(),
  };
}

function startedRunOf(run: StartedRun): DaemonRunId {
  if (run.id === undefined) {
    throw new Error("an episode opened before the daemon recorded its run");
  }
  return run.id;
}

function memoryStorage(now: () => number): Storage {
  const run: StartedRun = { id: undefined };
  const journal = createJournalRepositoryMemory({ now });
  const episodes = createEpisodeRepositoryMemory();
  const declarations = createDeclarationRepositoryMemory();
  const seatNames = createSeatNameRepositoryMemory();
  const resources = memoryResources();
  const results = createDoneRepositoryMemory();
  const launchers = new Map<string, LauncherBinding>();
  return {
    launchers: {
      list(): readonly LauncherBinding[] {
        return [...launchers.values()];
      },
      scoped(): readonly LauncherBinding[] {
        return [...launchers.values()].filter(
          (row) => row.managedSource !== undefined || row.realmPolicy !== undefined,
        );
      },
      forPid(pid: number): readonly LauncherBinding[] {
        return [...launchers.values()].filter((row) => row.childPid === pid || row.launcherPid === pid);
      },
      remove(seat: string): void {
        launchers.delete(seat);
      },
      get: (seat: string): LauncherBinding | undefined => launchers.get(seat),
      put: (binding: LauncherBinding): void => {
        launchers.set(binding.seat, binding);
      },
    },
    sessionBindings: createSessionBindingRepositoryMemory(),
    journal,
    runs: capturingRun(createDaemonRunRepositoryMemory(), run),
    recovery: createSeatRecoveryRepositoryMemory(),
    episodes,
    resources,
    declarations,
    deliveries: createDeliveryRepositoryMemory(),
    turnInbox: createTurnInboxRepositoryMemory(),
    workspaces: createWorkspaceRepositoryMemory(),
    seatNames,
    results,
    // Covers the episodes, the journal, the stored renames, the isolation records, the declarations and the Done
    // store's keyed recipients, so a failed run undoes their writes together, as the SQLite transaction over their
    // one connection does: a rename or its fold lands whole or not at all.
    seatStorage: createSeatStorageMemory({
      covers: [episodes, journal, seatNames, resources, declarations, results],
    }),
  };
}

function sqliteStorage(seatd: SeatdDatabase, options: Pick<StorageOptions, "now" | "logger">): Storage {
  const { now, logger } = options;
  const run: StartedRun = { id: undefined };
  return {
    launchers: sqliteLaunchers(seatd.database),
    sessionBindings: createSessionBindingRepositorySqlite(seatd.database),
    journal: createJournalRepositorySqlite({ database: seatd.database, now }),
    runs: capturingRun(createDaemonRunRepositorySqlite({ database: seatd.database }), run),
    recovery: createSeatRecoveryRepositorySqlite(seatd.database),
    episodes: createEpisodeRepositorySqlite({
      database: seatd.database,
      daemonRun: (): DaemonRunId => startedRunOf(run),
    }),
    resources: sqliteResources(seatd.database),
    declarations: createDeclarationRepositorySqlite({ database: seatd.database }),
    deliveries: createDeliveryRepositorySqlite({ database: seatd.database }),
    turnInbox: createTurnInboxRepositorySqlite({ database: seatd.database, logger }),
    workspaces: createWorkspaceRepositorySqlite(seatd.database),
    seatNames: createSeatNameRepositorySqlite(seatd.database),
    results: createDoneRepositorySqlite(seatd.database),
    // Over the same connection as every repository here, the episodes, the journal, the stored renames and the
    // declarations among them, so their writes share its transaction.
    seatStorage: createSeatStorageSqlite({ database: seatd.database }),
  };
}

/** The repositories over one storage choice, built together so no graph mixes the two. */
export interface Storage {
  readonly launchers: LauncherRepository;
  readonly sessionBindings: SessionBindingRepository;
  readonly workspaces: WorkspaceRepository;
  readonly journal: JournalRepository;
  readonly runs: DaemonRunRepository;
  readonly recovery: SeatRecoveryRepository;
  readonly episodes: EpisodeRepository;
  readonly resources: ResourceRepository;
  readonly declarations: DeclarationRepository;
  readonly deliveries: DeliveryRepository;
  /** The turn inbox's messages, kept from before their first receipt until seven days after they are over. */
  readonly turnInbox: TurnInboxRepository;
  /** The renames of running seats, which a later daemon takes up with the seats. */
  readonly seatNames: SeatNameRepository;
  /** Each run's final result and current work, which a seat's own Done records and `result` reads. */
  readonly results: DoneRepository;
  /** The one transaction the seat service's episode, journal and rename writes share. */
  readonly seatStorage: SeatStorage;
}

/** Which storage a daemon opens, and what it needs to open it. */
export interface StorageOptions {
  /** `memory` keeps every repository in process; `sqlite` opens the configured database path. */
  readonly kind: "sqlite" | "memory" | undefined;
  readonly databasePath: AbsolutePath;
  readonly logger: Logger;
  now(): number;
}

/**
 * Opens the storage the options name. The SQLite database joins the stack, so disposal closes it, a refused seal
 * included. Its files are its owner's alone, whatever the umask: the file is sealed before SQLite opens it, and the
 * `-wal` and `-shm` once it is open. `:memory:` names no file.
 */
export function openStorage(options: StorageOptions, stack: AsyncDisposableStack): Storage {
  const now = (): number => options.now();
  if (options.kind === "memory") {
    return memoryStorage(now);
  }
  const path = options.databasePath;
  const isFile = path !== IN_MEMORY_DATABASE;
  if (isFile) {
    sealDatabaseFile(path);
  }
  const storage = sqliteStorage(adoptStep(stack, "the database", openSeatdDatabase({ path })), {
    now,
    logger: options.logger,
  });
  if (isFile) {
    sealDatabaseCompanions(path);
  }
  return storage;
}
