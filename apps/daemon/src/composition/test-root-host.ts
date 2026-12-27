import type { HostFacts } from "@seatd/host/host-facts.port";
import { createHostServiceMemory } from "@seatd/host/host-service.memory";
import type { DaemonRootParts } from "./daemon-root.ts";
import { platformHost } from "./platform.ts";

/** What a test puts in place of this host. */
export interface TestRootMachine {
  /** The machine's facts, as memory ones whose available memory a test moves. Absent, this host's own. */
  readonly machine?: HostFacts;
}

/** The host a test's daemon runs on: this one, with no service manager, and the test's machine when it gives one. */
export function testRootHost(options: TestRootMachine): DaemonRootParts["host"] {
  const host = platformHost();
  return { ...host, service: createHostServiceMemory(), machine: options.machine ?? host.machine };
}
