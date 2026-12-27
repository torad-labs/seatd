import { afterAll } from "bun:test";
import { runDoneRepositoryContract } from "#features/done/done.repository.contract.ts";
import { createDoneRepositorySqlite } from "./done.sqlite.ts";
import { openSeatdDatabase } from "./seatd-database.ts";

// Each contract test opens its own database, and they all stay open until the file's tests are done.
const openDatabases = new DisposableStack();

afterAll(() => {
  openDatabases.dispose();
});

runDoneRepositoryContract("the runs' results in seatd.db", () =>
  createDoneRepositorySqlite(openDatabases.use(openSeatdDatabase({ path: ":memory:" })).database),
);
