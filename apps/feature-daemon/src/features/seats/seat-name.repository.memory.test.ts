import { runSeatNameRepositoryContract } from "./seat-name.repository.contract.ts";
import { createSeatNameRepositoryMemory } from "./seat-name.repository.memory.ts";

runSeatNameRepositoryContract("the memory seat renames", createSeatNameRepositoryMemory);
