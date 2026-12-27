import { resourceContract } from "./seat-isolation.repository.contract.ts";
import { memoryResources } from "./seat-isolation.repository.memory.ts";

resourceContract(memoryResources);
