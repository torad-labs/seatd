import { describe, expect, test } from "bun:test";
import type { SeatRow } from "@seatd/protocol/verb-results-roster";
import { seatRow } from "../roster/_seat-row.ts";
import { countsOf, type PlacedSeat } from "../roster/roster-groups.policy.ts";
import { tableLines } from "../style/blocks.policy.ts";
import { PLAIN_LOOK } from "../style/look.policy.ts";
import { plainText } from "../style/paint.policy.ts";
import { NO_SAMPLES } from "../top/top-samples.policy.ts";
import { seatCells } from "../top/top-seat-line.policy.ts";
import { rosterBlock } from "./roster-view.policy.ts";

/*
 * What a roster shows of a seat the daemon assessed as unknown. Protocol 1 lists such a seat as working, so a list that
 * read the legacy word alone drew an unobservable seat as one at work. A row that carries the assessed state is drawn by
 * it; a row from an older daemon has only the legacy word, and is drawn by that.
 */

function placed(name: string, fields: Partial<SeatRow>): PlacedSeat {
  return { row: seatRow(name, fields), repo: "acme/w", work: "main", group: "no group", folder: undefined };
}

const SEATS: readonly PlacedSeat[] = [
  placed("assessed-unknown", { pid: 1, activity: "working", assessedActivity: "unknown" }),
  placed("at-work", { pid: 2, activity: "working", assessedActivity: "working" }),
  placed("older-daemon", { pid: 3, activity: "working" }),
];

function printed(): string[] {
  return rosterBlock({ seats: SEATS, levels: ["repo"], look: PLAIN_LOOK }).map((line) => plainText(line));
}

describe("the seat list, for a seat assessed unknown", () => {
  test("draws it as unknown and not as working, beside the seats that are working", () => {
    const lines = printed();
    expect(lines.find((line) => line.includes("assessed-unknown"))).toContain("unknown");
    expect(lines.find((line) => line.includes("assessed-unknown"))).not.toContain("working");
    expect(lines.find((line) => line.includes("at-work"))).toContain("working");
  });

  test("keeps the legacy word for a row from an older daemon", () => {
    expect(printed().find((line) => line.includes("older-daemon"))).toContain("working");
  });

  test("counts it on its own in the totals, not among the working", () => {
    expect(printed()[0]).toBe("3 seats: 2 working, 0 idle, 0 waiting, 1 unknown, 0 exited");
    expect(countsOf(SEATS)).toMatchObject({ working: 2, unknown: 1 });
  });
});

describe("the top line, for a seat assessed unknown", () => {
  const drawing = {
    frame: {
      at: 0,
      seats: SEATS,
      usageReply: undefined,
      usage: undefined,
      records: undefined,
      groups: new Map(),
    },
    samples: NO_SAMPLES,
    selected: undefined,
    now: 0,
    look: PLAIN_LOOK,
  };

  function cellText(name: string): string {
    const seat = SEATS.find((candidate) => candidate.row.seat === name);
    if (seat === undefined) {
      throw new Error(`no seat ${name}`);
    }
    return tableLines({ rows: [seatCells(seat, drawing)] })
      .map((line) => plainText(line))
      .join("\n");
  }

  test("reads unknown for the assessed seat and working for the older daemon's", () => {
    expect(cellText("assessed-unknown")).toContain("unknown");
    expect(cellText("assessed-unknown")).not.toContain("working");
    expect(cellText("older-daemon")).toContain("working");
  });
});
