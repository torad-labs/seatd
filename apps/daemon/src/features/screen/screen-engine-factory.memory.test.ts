import { describeScreenEngineContract } from "./screen-engine-factory.contract.ts";
import { createMemoryScreenEngineFactory } from "./screen-engine-factory.memory.ts";

// The double has no clock of its own: it flushes a held update whenever it is ticked.
describeScreenEngineContract("memory", {
  create: createMemoryScreenEngineFactory,
  reachSyncDeadline: () => Promise.resolve(),
});
