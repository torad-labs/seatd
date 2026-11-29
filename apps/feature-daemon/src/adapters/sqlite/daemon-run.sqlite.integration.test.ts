import type { Database } from "bun:sqlite";
import { afterAll } from "bun:test";
import { describeDaemonRunRepositoryContract } from "#features/daemon/daemon-run.repository.contract.ts";
import { createDaemonRunRepositorySqlite } from "./daemon-run.sqlite.ts";
import { openSeatdDatabase } from "./seatd-database.ts";

/** Each test of the contract opens a database of its own, and they all stay open until the file is done. */
const openDatabases = new DisposableStack();

afterAll(() => {
  openDatabases.dispose();
});

function openMemoryDatabase(): Database {
  return openDatabases.use(openSeatdDatabase({ path: ":memory:" })).database;
}

describeDaemonRunRepositoryContract("sqlite", () =>
  createDaemonRunRepositorySqlite({ database: openMemoryDatabase() }),
);
