import type { Result } from "#kernel/result.ts";
import type { ScopeName } from "#kernel/scope-name.ts";

/** What a seat's scope uses now, and the memory caps it holds. */
export interface ScopeUse {
  /** Memory in use, in bytes. */
  readonly memoryBytes: number;
  /** CPU time since the scope started, in microseconds, and its user and system parts. */
  readonly cpuUsec: number;
  readonly cpuUserUsec: number;
  readonly cpuSystemUsec: number;
  /** Threads and processes together. */
  readonly tasks: number;
  /** The caps held, in bytes; undefined where none is held. */
  readonly memoryHigh: number | undefined;
  readonly memoryMax: number | undefined;
}

/** A seat's leader and the scope it was started in, which the leader must be in. */
export interface ScopeLeader {
  readonly pid: number;
  readonly scope: ScopeName;
}

/**
 * What seat usage reads of a seat's containment (28-seat-groups.md). A read that fails says why, and a leader that is
 * not in its scope is such a failure, never another process's figures. Every adapter passes scope-usage.contract.ts.
 */
export interface ScopeUsage {
  /**
   * `summed` where the host keeps no account of a seat's use and it is added up over the processes seen
   * (`ContainmentCapabilities.usage`), so CPU time can fall; absent, the host keeps the account.
   */
  readonly accounting?: "summed";
  read(leader: ScopeLeader): Promise<Result<ScopeUse, string>>;
}
