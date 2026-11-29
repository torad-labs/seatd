import type { Result } from "#kernel/result.ts";
import type { CapName, SeatCaps } from "#kernel/seat-caps.ts";
import type { SeatGroup } from "#kernel/seat-group.ts";

/**
 * A group's caps as its containment holds them, each in its cap's unit: memory in bytes, the quota in percent of one
 * CPU, tasks as a count and the weights from 1 to 10000. Undefined is no cap, and for a weight the default of 100.
 */
export type HeldCaps = { readonly [Name in CapName]: number | undefined };

/** One seat scope in a group, and the group that holds it: the group itself or one nested in it. */
export interface GroupedScope {
  readonly scope: string;
  readonly group: SeatGroup;
}

/**
 * What a group uses and holds as it is read. A group whose containment is not running uses nothing and holds no
 * scope, and still holds the caps set on it, which apply once a seat starts in it.
 */
export interface GroupReading {
  readonly isActive: boolean;
  /** Memory in use, in bytes. */
  readonly memoryBytes: number;
  /** CPU time since the group's containment started, in microseconds, and its user and system parts. */
  readonly cpuUsec: number;
  readonly cpuUserUsec: number;
  readonly cpuSystemUsec: number;
  /** Threads and processes together. */
  readonly tasks: number;
  readonly caps: HeldCaps;
  readonly scopes: readonly GroupedScope[];
}

/**
 * Where a group's seats run together (28-seat-groups.md). Each call answers why the host could not do what it asked,
 * as a reason a caller can read. Every adapter passes group-containment.contract.ts.
 */
export interface GroupContainment {
  /** The host's name for the group's containment, which a reply names it by. */
  nameOf(group: SeatGroup): string;
  /**
   * Sets the caps asked on the group and leaves the rest as they are. `none` removes a cap. Refuses with a reason
   * where the host's containment cannot cap a group (`ContainmentCapabilities.hasGroupCaps`).
   */
  setCaps(group: SeatGroup, caps: SeatCaps): Promise<Result<void, string>>;
  read(group: SeatGroup): Promise<Result<GroupReading, string>>;
}
