import { runDeliveryRepositoryContract } from "./delivery.repository.contract.ts";
import { createDeliveryRepositoryMemory } from "./delivery.repository.memory.ts";

runDeliveryRepositoryContract("the memory delivery repository", () => createDeliveryRepositoryMemory());
