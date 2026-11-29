import type { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { runSeatStorageContract, type SeatStores } from "#features/seats/seat-storage.contract.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { createDaemonRunRepositorySqlite } from "./daemon-run.sqlite.ts";
import { createEpisodeRepositorySqlite } from "./episode.sqlite.ts";
import { createJournalRepositorySqlite } from "./journal.sqlite.ts";
import { mintEpisodeId } from "./row-values.policy.ts";
import { createSeatStorageSqlite } from "./seat-storage.sqlite.ts";
import { openSeatdDatabase } from "./seatd-database.ts";

const RUN_STARTED_AT = 1000;
const DAEMON_PID = 4242;
const JOURNAL_NOW = 2000;
/** A row id no episode was ever given. */
const UNUSED_EPISODE_ROW = 999;

// The contract opens the stores for each of its tests, and they all stay open until the file's tests are done.
const openDatabases = new DisposableStack();

afterAll(() => {
  openDatabases.dispose();
});

function openMemoryDatabase(): Database {
  return openDatabases.use(openSeatdDatabase({ path: ":memory:" })).database;
}

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`seat name in test setup is not canonical: ${raw}`);
  }
  return parsed.value;
}

/** The episodes, the journal and the seat storage over one `seatd.db`, as the composition root builds them. */
function createStores(): SeatStores & { readonly database: Database } {
  const database = openMemoryDatabase();
  const run = createDaemonRunRepositorySqlite({ database }).start(RUN_STARTED_AT, DAEMON_PID);
  return {
    database,
    storage: createSeatStorageSqlite({ database }),
    episodes: createEpisodeRepositorySqlite({ database, daemonRun: () => run }),
    journal: createJournalRepositorySqlite({ database, now: () => JOURNAL_NOW }),
  };
}

runSeatStorageContract("the SQLite seat storage", createStores);

describe("the SQLite seat storage", () => {
  test("a journal line the database refuses undoes the stamp it describes and ends the transaction", () => {
    const stores = createStores();
    const seat = seatNamed("builder-a");
    const episode = stores.episodes.open({
      seat,
      label: undefined,
      provider: "/usr/bin/claude",
      pid: 4242,
      scope: undefined,
      startedAt: 1000,
      labels: {},
    });
    expect(() =>
      stores.storage.transaction(() => {
        stores.episodes.stampTerminal(episode, {
          reason: "killed",
          at: 2000,
          exit: undefined,
          cause: undefined,
        });
        // An episode id with no row breaks the journal's foreign key, so the insert itself throws.
        stores.journal.append({
          kind: "episode_terminated",
          seat,
          episode: mintEpisodeId(UNUSED_EPISODE_ROW),
          body: { reason: "killed" },
        });
      }),
    ).toThrow();
    expect(stores.episodes.get(episode)?.terminal).toBeUndefined();
    expect(stores.database.inTransaction).toBe(false);
  });
});
