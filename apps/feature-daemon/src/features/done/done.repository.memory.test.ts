import { runDoneRepositoryContract } from "./done.repository.contract.ts";
import { createDoneRepositoryMemory } from "./done.repository.memory.ts";

runDoneRepositoryContract("the memory store of runs' results", createDoneRepositoryMemory);
