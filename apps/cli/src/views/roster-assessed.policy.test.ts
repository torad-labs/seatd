import { expect, test } from "bun:test";
import type { SeatRow } from "@seatd/protocol/verb-results-roster";
import { seatRow } from "../roster/_seat-row.ts";
import type { PlacedSeat } from "../roster/roster-groups.policy.ts";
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

const ACTIVITY = /\b(?:working|unknown)\b/gu;
const SEATS: readonly PlacedSeat[] = [
  placed("unobserved", { pid: 1, activity: "working", assessedActivity: "unknown" }),
  placed("at-work", { pid: 2, activity: "working", assessedActivity: "working" }),
  placed("older-daemon", { pid: 3, activity: "working" }),
];

test("list and top agree on assessed activity and fall back to the legacy word only when absent", () => {
  const lines = rosterBlock({ seats: SEATS, levels: ["repo"], look: PLAIN_LOOK }).map(plainText);
  expect(lines[0]).toBe("3 seats: 2 working, 0 idle, 0 waiting, 1 unknown, 0 exited");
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

  const top = tableLines({ rows: SEATS.map((seat) => seatCells(seat, drawing)) }).map(plainText);
  const observed = (view: readonly string[]): string[][] =>
    SEATS.map(({ row }) => [...(view.find((line) => line.includes(row.seat))?.match(ACTIVITY) ?? [])]);
  expect(observed(lines)).toEqual([["unknown"], ["working"], ["working"]]);
  expect(observed(top)).toEqual(observed(lines));
});
