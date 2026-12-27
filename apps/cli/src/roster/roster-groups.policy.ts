import { homeWritten, ownerNameOf } from "@seatd/client/git-files-policy";
import type { WorkingFolder } from "@seatd/client/working-folder";
import { activityOfRow, type SeatRow } from "@seatd/protocol/verb-results-roster";

/**
 * How `seatd list` sorts the seats into groups: by the repository each works in, the work it is on, and its
 * resource group, in the order `--by` names them. Groups go by name, and the seats in a group by name with
 * the exited ones last.
 */

const NO_REPO = "no repo";
const UNKNOWN = "unknown";
const NO_WORK = "none";
const NO_GROUP = "no group";
const UNKNOWN_PLACE: WorkingFolder = Object.freeze({ kind: "unknown" });

function repoOf(place: WorkingFolder, home: string | undefined): string {
  switch (place.kind) {
    case "repository": {
      if (place.origin !== undefined) {
        return ownerNameOf(place.origin) ?? homeWritten({ folder: place.folder, home });
      }
      return homeWritten({ folder: place.folder, home });
    }
    case "outside":
      return NO_REPO;
    default:
      return UNKNOWN;
  }
}

function checkoutOf(place: WorkingFolder): string {
  switch (place.kind) {
    case "repository":
      return place.checkout ?? NO_WORK;
    case "outside":
      return NO_WORK;
    default:
      return UNKNOWN;
  }
}

function byName(first: string, second: string): number {
  if (first < second) {
    return -1;
  }
  return Number(first > second);
}

/** Seats by name, the exited ones after every running one. */
function bySeat(first: PlacedSeat, second: PlacedSeat): number {
  return (
    Number(first.row.hasExited) - Number(second.row.hasExited) || byName(first.row.seat, second.row.seat)
  );
}

/** What `--by` may group the seats by. */
export type RosterLevel = "repo" | "work" | "group";

export const ROSTER_LEVELS: readonly RosterLevel[] = ["repo", "work", "group"];

/** The grouping when `--by` is not given: by repository, then by work. */
export const DEFAULT_LEVELS: readonly RosterLevel[] = ["repo", "work"];

/** A seat with the group it falls in at each level. */
export interface PlacedSeat {
  readonly row: SeatRow;
  readonly repo: string;
  readonly work: string;
  readonly group: string;
  /** The seat's folder, home written as `~`, where no repository says where it is. */
  readonly folder: string | undefined;
}

/** A group of seats: its name, every seat in it, and the groups the next level makes of them. */
export interface SeatGroup {
  readonly label: string;
  readonly seats: readonly PlacedSeat[];
  readonly groups: readonly SeatGroup[];
}

/** How many seats there are, and how many of them are working, idle, waiting and exited. */
export interface RosterCounts {
  readonly seats: number;
  readonly working: number;
  readonly idle: number;
  readonly waiting: number;
  /** Live seats the daemon assessed as unknown, which protocol 1 lists as working: counted on their own. */
  readonly unknown: number;
  readonly exited: number;
}

/**
 * Each row with its groups: the repository its folder lies in, its work label or else what its folder has
 * checked out, and its resource group. A row with no folder is under unknown, as its work is without a label.
 */
export function placedSeatsOf(input: {
  readonly rows: readonly SeatRow[];
  readonly places: ReadonlyMap<string, WorkingFolder>;
  readonly home: string | undefined;
}): readonly PlacedSeat[] {
  const { places, home } = input;
  return input.rows.map((row): PlacedSeat => {
    let place = UNKNOWN_PLACE;
    let folder: string | undefined;
    if (row.workDir !== undefined) {
      place = places.get(row.workDir) ?? UNKNOWN_PLACE;
      if (place.kind === "outside") {
        folder = homeWritten({ folder: row.workDir, home });
      }
    }
    return {
      row,
      repo: repoOf(place, home),
      work: row.work ?? checkoutOf(place),
      group: row.group ?? NO_GROUP,
      folder,
    };
  });
}

/** The seats grouped at each level in turn, the first outermost; no levels makes no groups. */
export function seatGroupsOf(
  seats: readonly PlacedSeat[],
  levels: readonly RosterLevel[],
): readonly SeatGroup[] {
  const [level, ...inner] = levels;
  if (level === undefined) {
    return [];
  }
  const byLabel = new Map<string, PlacedSeat[]>();
  for (const seat of seats) {
    const label = seat[level];
    byLabel.set(label, [...(byLabel.get(label) ?? []), seat]);
  }
  return [...byLabel.keys()].toSorted(byName).map((label): SeatGroup => {
    const members = (byLabel.get(label) ?? []).toSorted(bySeat);
    return { label, seats: members, groups: seatGroupsOf(members, inner) };
  });
}

/** Every seat in the order the list prints them when it groups nothing. */
export function sortedSeats(seats: readonly PlacedSeat[]): readonly PlacedSeat[] {
  return seats.toSorted(bySeat);
}

/** How many of the seats there are, how many are working, idle and waiting, and how many have exited. */
export function countsOf(seats: readonly PlacedSeat[]): RosterCounts {
  const counted = (activity: SeatRow["activity"]): number =>
    seats.filter((seat) => activityOfRow(seat.row) === activity).length;
  return {
    seats: seats.length,
    working: counted("working"),
    idle: counted("idle"),
    waiting: counted("waiting"),
    unknown: seats.filter((seat) => seat.row.assessedActivity === "unknown" && !seat.row.hasExited).length,
    exited: seats.filter((seat) => seat.row.hasExited).length,
  };
}
