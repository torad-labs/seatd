import { err, ok, type Result } from "#kernel/result.ts";
import type { ScopeLeader, ScopeUsage, ScopeUse } from "./scope-usage.port.ts";

/** Seat scopes' use kept in memory: a scope reads what a test laid for it, and one with nothing laid cannot be read. */
export interface ScopeUsageMemory extends ScopeUsage {
  lay(scope: string, use: ScopeUse): void;
}

export function createScopeUsageMemory(): ScopeUsageMemory {
  const uses = new Map<string, ScopeUse>();
  return {
    lay: (scope: string, use: ScopeUse): void => {
      uses.set(scope, use);
    },
    read: (leader: ScopeLeader): Promise<Result<ScopeUse, string>> => {
      const use = uses.get(leader.scope);
      if (use === undefined) {
        return Promise.resolve(err(`${leader.scope} has no use laid for it`));
      }
      return Promise.resolve(ok(use));
    },
  };
}
