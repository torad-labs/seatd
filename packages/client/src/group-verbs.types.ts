import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { Result } from "@seatd/protocol/protocol-result";
import type { GroupSetResult, GroupStatusResult } from "@seatd/protocol/verb-group";
import type { ClientFailure } from "./client-failure.ts";

/** `groupSet` and `groupStatus`, behind `seat-groups` (28-seat-groups.md). */
export interface GroupClientVerbs {
  /**
   * Sets the caps given on the group's slice, each as the daemon reads one: a size such as `8G` or bytes for memory,
   * `400%` for the quota, a number for tasks and the weights, or `none` to remove it. A cap left out is kept.
   */
  groupSet(group: string, caps: JsonObject): Promise<Result<GroupSetResult, ClientFailure>>;
  /** What the group's slice uses and holds, and the seats in it and in the groups inside it. */
  groupStatus(group: string): Promise<Result<GroupStatusResult, ClientFailure>>;
}
