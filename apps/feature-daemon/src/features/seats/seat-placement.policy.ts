import { ok, type Result } from "#kernel/result.ts";
import { type CapAmounts, parseSeatLimits } from "#kernel/seat-caps.ts";
import { parseSeatGroup, type SeatGroup } from "#kernel/seat-group.ts";
import { parseWorkLabel, type WorkLabel } from "#kernel/work-label.ts";

/** The group a seat runs in, its scope's own caps and the work it is part of, as a spawn asked them. */
interface SeatPlacement {
  readonly group?: SeatGroup;
  readonly limits?: CapAmounts;
  readonly work?: WorkLabel;
}

/**
 * A spawn's group, its seat's own caps and its work label, each judged here so a name that is not a group's, a cap
 * that is not one or a label that is not one is refused before anything is minted (28-seat-groups.md). Whether a cap
 * is within the daemon's ceiling is the seat service's to judge.
 */
function parsePlacement(asked: {
  readonly group?: string | undefined;
  readonly limits?: unknown;
  readonly work?: string | undefined;
}): Result<SeatPlacement, string> {
  const placement: { group?: SeatGroup; limits?: CapAmounts; work?: WorkLabel } = {};
  if (asked.group !== undefined) {
    const group = parseSeatGroup(asked.group);
    if (!group.ok) {
      return group;
    }
    placement.group = group.value;
  }
  if (asked.limits !== undefined) {
    const limits = parseSeatLimits(asked.limits, "limits");
    if (!limits.ok) {
      return limits;
    }
    placement.limits = limits.value;
  }
  if (asked.work !== undefined) {
    const work = parseWorkLabel(asked.work);
    if (!work.ok) {
      return work;
    }
    placement.work = work.value;
  }
  return ok(placement);
}

export type { SeatPlacement };
export { parsePlacement };
