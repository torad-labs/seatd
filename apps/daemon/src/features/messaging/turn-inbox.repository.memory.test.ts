import { runTurnInboxRepositoryContract } from "./turn-inbox.repository.contract.ts";
import { createTurnInboxRepositoryMemory } from "./turn-inbox.repository.memory.ts";

runTurnInboxRepositoryContract("the memory turn inbox repository", () => createTurnInboxRepositoryMemory());
