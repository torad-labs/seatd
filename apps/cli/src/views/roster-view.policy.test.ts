import { describe, expect, test } from "bun:test";
import type { SeatRow } from "@seatd/protocol/verb-results-roster";
import { seatRow } from "../roster/_seat-row.ts";
import type { PlacedSeat } from "../roster/roster-groups.policy.ts";
import { PLAIN_LOOK } from "../style/_plain-look.ts";
import type { Look } from "../style/look.policy.ts";
import { plainText } from "../style/paint.policy.ts";
import { type RecentActivity, rosterBlock } from "./roster-view.policy.ts";

const ASCII_LOOK: Look = { ...PLAIN_LOOK, isAscii: true };
const COLUMN_GAP = /\s{2,}/u;
const MINUTE_MS = 60_000;
const NOW = 1_800_000_000_000;
const STRIP_MINUTES = 4;
const AGO = { alpha: 1.9, b: 1.6 } as const;

/** alpha has worked for the last two minutes, b died most of two minutes ago, and cut has no record. */
const RECENT: RecentActivity = {
  now: NOW,
  minutes: STRIP_MINUTES,
  records: new Map([
    ["alpha", { held: null, changes: [{ state: "working", at: NOW - AGO.alpha * MINUTE_MS }] }],
    ["b", { held: { state: "idle", at: 0 }, changes: [{ state: "dead", at: NOW - AGO.b * MINUTE_MS }] }],
  ]),
};

function seat(name: string, fields: Partial<SeatRow> & Partial<Omit<PlacedSeat, "row">> = {}): PlacedSeat {
  const { repo = "acme/w", work = "main", group = "no group", folder, ...row } = fields;
  return { row: seatRow(name, row), repo, work, group, folder };
}

const SEATS: readonly PlacedSeat[] = [
  seat("alpha", { pid: 11, activity: "working", episodeLabel: "ep-1" }),
  seat("b", { pid: 2, hasExited: true, exitCode: 3, activity: "dead" }),
  seat("cut", { pid: 0, work: "feature/x", activity: "waiting" }),
  seat("loose", { pid: 4, repo: "no repo", work: "none", folder: "/tmp/loose", activity: "unknown" }),
  seat("sig", { pid: 5, repo: "no repo", work: "none", hasExited: true, signal: 15, activity: "dead" }),
];

function seatsNamed(...names: readonly string[]): readonly PlacedSeat[] {
  return SEATS.filter((placed) => names.includes(placed.row.seat));
}

describe("what a person reads of the seat list", () => {
  test("one level makes one heading a seat sits under, drawn in ASCII when the look asks", () => {
    expect(rosterBlock({ seats: SEATS, levels: ["work"], look: ASCII_LOOK }).map(plainText)).toEqual([
      "5 seats: 1 working, 0 idle, 1 waiting, 2 exited",
      "|- feature/x  1 seat - 0 working",
      "|  `- ~ cut    waiting  running    pid -",
      "|- main  2 seats - 1 working",
      "|  |- * alpha  working  running    pid 11  ep-1",
      "|  `- x b      dead     exited 3   pid 2",
      "`- none  2 seats - 0 working",
      "   |- ? loose  unknown  running    pid 4         /tmp/loose",
      "   `- x sig    dead     signal 15  pid 5",
    ]);
  });

  test("no seats is said in words", () => {
    expect(rosterBlock({ seats: [], levels: ["repo"], look: PLAIN_LOOK }).map(plainText)).toEqual([
      "no seats",
    ]);
  });
});

describe("a seat Claude Desktop started", () => {
  const desktopSession = "local_2c9c7404-6835-4311-8fff-b11ab2550f7c";

  test("a linked seat appends its Desktop id in the tree and adds a column before RECENT in a flat list", () => {
    const desk = seat("desk", { pid: 7, isPipe: true, hostSession: desktopSession });
    const tree = rosterBlock({ seats: [...seatsNamed("alpha"), desk], levels: ["work"], look: PLAIN_LOOK });
    expect(tree.map(plainText)).toEqual([
      "2 seats: 1 working, 1 idle, 0 waiting, 0 exited",
      "└─ main  2 seats · 1 working",
      "   ├─ ● alpha  working  running       pid 11  ep-1",
      `   └─ ○ desk   idle     running pipe  pid 7           desktop ${desktopSession}`,
    ]);
    const seats = seatsNamed("b", "alpha");
    const flat = (rows: readonly PlacedSeat[]): string[] =>
      rosterBlock({ seats: rows, levels: [], look: PLAIN_LOOK, recent: RECENT }).map((line) =>
        plainText(line).trimEnd(),
      );
    const withoutHistory = rosterBlock({ seats, levels: [], look: PLAIN_LOOK }).map((line) =>
      plainText(line).trimEnd(),
    );
    expect(withoutHistory).toEqual([
      "SEAT   REPO    WORK  ACTIVITY   STATE     PID  EPISODE",
      "alpha  acme/w  main  ● working  running   11   ep-1",
      "b      acme/w  main  ✗ dead     exited 3  2    -",
    ]);
    expect(flat(seats)).toEqual([
      "SEAT   REPO    WORK  ACTIVITY   STATE     PID  EPISODE  RECENT",
      "alpha  acme/w  main  ● working  running   11   ep-1     ··●●",
      "b      acme/w  main  ✗ dead     exited 3  2    -        ○○✗✗",
    ]);
    const linked = flat([...seats, desk]);
    expect(linked.map((line) => line.trim().split(COLUMN_GAP).slice(-2))).toEqual([
      ["DESKTOP", "RECENT"],
      ["-", "··●●"],
      [desktopSession, "····"],
      ["-", "○○✗✗"],
    ]);
  });
});

describe("each seat's recent activity in the list", () => {
  test("each seat line carries its strip after its name where the daemon keeps history, an empty one without a record", () => {
    const lines = rosterBlock({
      seats: seatsNamed("alpha", "b", "cut"),
      levels: ["repo", "work"],
      look: PLAIN_LOOK,
      recent: RECENT,
    });
    expect(lines.map((line) => plainText(line))).toEqual([
      "3 seats: 1 working, 0 idle, 1 waiting, 1 exited",
      "└─ acme/w  3 seats · 1 working",
      "   ├─ feature/x  1 seat · 0 working",
      "   │  └─ ◐ cut    ····  waiting  running   pid -",
      "   └─ main  2 seats · 1 working",
      "      ├─ ● alpha  ··●●  working  running   pid 11  ep-1",
      "      └─ ✗ b      ○○✗✗  dead     exited 3  pid 2",
    ]);
  });
});
