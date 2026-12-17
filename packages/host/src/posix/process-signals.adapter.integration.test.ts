import { ofThisPlatform } from "../_platform-tests.ts";
import { createDarwinProcessFacts } from "../darwin/process-facts.adapter.ts";
import { createLinuxProcessFacts } from "../linux/process-facts.adapter.ts";
import { processSignalsContract } from "../process-signals.contract.ts";
import { createRealSignalWorld } from "./_signal-world.ts";

/*
 * Presence and signals against the running kernel, by the suite the memory host answers too: its zombies, its groups
 * whose leaders have exited, and its refusals are the kernel's own.
 */

processSignalsContract("the running kernel", () =>
  createRealSignalWorld(
    ofThisPlatform({ linux: createLinuxProcessFacts, darwin: createDarwinProcessFacts })(),
  ),
);
