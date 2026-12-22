import { expect, test } from "bun:test";
import { hostFactsContract } from "./host-facts.contract.ts";
import { createHostFactsMemory, type HostFactsMemoryOptions } from "./host-facts.memory.ts";

/** 16 GiB. */
const MEMORY_BYTES = 17_179_869_184;
/** 6 GiB. */
const AVAILABLE_BYTES = 6_442_450_944;
const FACTS: HostFactsMemoryOptions = {
  memoryBytes: MEMORY_BYTES,
  availableMemoryBytes: () => AVAILABLE_BYTES,
  bootId: "memory-boot",
  pidDomain: "memory:pid-space",
};

hostFactsContract("in memory", () => createHostFactsMemory(FACTS));

test("a machine in memory says nothing it was not given", () => {
  const facts = createHostFactsMemory();
  expect([facts.memoryBytes(), facts.availableMemoryBytes(), facts.bootId(), facts.pidDomain()]).toEqual([
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
});
