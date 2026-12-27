import { describeDaemonRunRepositoryContract } from "./daemon-run.repository.contract.ts";
import { createDaemonRunRepositoryMemory } from "./daemon-run.repository.memory.ts";

describeDaemonRunRepositoryContract("memory", createDaemonRunRepositoryMemory);
