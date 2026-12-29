import type { ClientFailure } from "@seatd/client/client-failure";
import type { Result } from "@seatd/protocol/protocol-result";
import type { GroupStatusResult } from "@seatd/protocol/verb-group";
import type { StatusResult } from "@seatd/protocol/verb-results-status";
import type { SeatScopeUsage, SeatUsageResult } from "@seatd/protocol/verb-seat-usage";
import type { PlacedSeat } from "../roster/roster-groups.policy.ts";
import type { Look } from "../style/look.policy.ts";
import type { Line } from "../style/rich-line.types.ts";
import type { StripRecord } from "../views/activity-strip.policy.ts";
import type { TopSamples } from "./top-samples.policy.ts";
import type { TopState } from "./top-state.policy.ts";

/**
 * One reading of the daemon by `seatd top`: the seats placed in their repositories and work, and, where the daemon
 * answers them, each seat's usage, its last half hour of activity and the resource groups in view. A part the
 * daemon does not answer is undefined, and its columns are left empty.
 */
export interface TopFrame {
  readonly at: number;
  readonly seats: readonly PlacedSeat[];
  /** The usage reply as it came, which the samples are taken from. */
  readonly usageReply: SeatUsageResult | undefined;
  readonly usage: ReadonlyMap<string, SeatScopeUsage> | undefined;
  readonly records: ReadonlyMap<string, StripRecord> | undefined;
  readonly groups: ReadonlyMap<string, GroupStatusResult>;
}

/** What the daemon answered for the seat whose panel is open: its status, or why it gave none. */
export interface TopStatus {
  readonly seat: string;
  readonly read: Result<StatusResult, ClientFailure>;
}

/** The terminal's size, in cells. */
export interface TopSize {
  readonly cols: number;
  readonly rows: number;
}

/** Everything one drawing of the screen is made from. */
export interface TopView {
  readonly frame: TopFrame | undefined;
  readonly samples: TopSamples;
  readonly state: TopState;
  /** What the panel shows, once it has been read. */
  readonly status: TopStatus | undefined;
  /** A line about the view itself: the daemon lost, a seat detached from. */
  readonly notice: Line | undefined;
  /** How the screen is drawn, as wide as `size`. */
  readonly look: Look;
  readonly size: TopSize;
  readonly intervalMs: number;
  readonly now: number;
}
