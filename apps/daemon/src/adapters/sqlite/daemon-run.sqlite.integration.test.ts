import { describeDaemonRunRepositoryContract } from "#features/daemon/daemon-run.repository.contract.ts";
import { memoryDatabases } from "./_memory-database.ts";
import { createDaemonRunRepositorySqlite } from "./daemon-run.sqlite.ts";

const memoryDatabase = memoryDatabases();

describeDaemonRunRepositoryContract("sqlite", () =>
  createDaemonRunRepositorySqlite({ database: memoryDatabase() }),
);
