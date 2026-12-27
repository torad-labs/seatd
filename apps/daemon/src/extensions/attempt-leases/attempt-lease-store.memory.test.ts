import { attemptStoreContract } from "./attempt-lease-store.contract.ts";
import { memoryAttemptStore } from "./attempt-lease-store.memory.ts";

attemptStoreContract(memoryAttemptStore);
