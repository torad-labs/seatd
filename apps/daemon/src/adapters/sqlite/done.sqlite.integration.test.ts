import { runDoneRepositoryContract } from "#features/done/done.repository.contract.ts";
import { memoryDatabases } from "./_memory-database.ts";
import { createDoneRepositorySqlite } from "./done.sqlite.ts";

const memoryDatabase = memoryDatabases();

runDoneRepositoryContract("the runs' results in seatd.db", () =>
  createDoneRepositorySqlite(memoryDatabase()),
);
