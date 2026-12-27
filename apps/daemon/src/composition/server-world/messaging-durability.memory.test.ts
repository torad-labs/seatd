import { createDeliveryRepositoryMemory } from "#features/messaging/delivery.repository.memory.ts";
import { runMessagingDurabilityContract } from "./messaging-durability.contract.ts";

// The memory outbox is one instance: a restarted daemon opens the same rows the stopped one wrote.
runMessagingDurabilityContract("the memory outbox", () => {
  const outbox = createDeliveryRepositoryMemory();
  return { open: () => outbox };
});
