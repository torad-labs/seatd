import { runSeatRepositoryContract } from "./seat.repository.contract.ts";
import { createSeatRepositoryMemory } from "./seat.repository.memory.ts";

runSeatRepositoryContract("the memory seat registry", createSeatRepositoryMemory);
