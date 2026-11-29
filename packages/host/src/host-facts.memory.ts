import type { HostFacts } from "./host-facts.port.ts";

/** A machine in memory: the facts a test gives it, each undefined unless given. */
export interface HostFactsMemoryOptions {
  readonly memoryBytes?: number | undefined;
  readonly bootId?: string | undefined;
  readonly pidDomain?: string | undefined;
}

export function createHostFactsMemory(options: HostFactsMemoryOptions = {}): HostFacts {
  return {
    memoryBytes: (): number | undefined => options.memoryBytes,
    bootId: (): string | undefined => options.bootId,
    pidDomain: (): string | undefined => options.pidDomain,
  };
}
