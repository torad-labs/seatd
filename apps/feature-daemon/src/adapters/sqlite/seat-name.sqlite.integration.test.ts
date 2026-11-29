import { afterAll } from "bun:test";
import { runSeatNameRepositoryContract } from "#features/seats/seat-name.repository.contract.ts";
import { createSeatNameRepositorySqlite } from "./seat-name.sqlite.ts";
import { openSeatdDatabase } from "./seatd-database.ts";

// Each contract test opens its own database, and they all stay open until the file's tests are done.
const openDatabases = new DisposableStack();

afterAll(() => {
  openDatabases.dispose();
});

runSeatNameRepositoryContract("the renames of running seats in seatd.db", () =>
  createSeatNameRepositorySqlite(openDatabases.use(openSeatdDatabase({ path: ":memory:" })).database),
);
