import { describe, expect, test } from "bun:test";
import type { FolderPlace } from "@seatd/client/folder-place";
import type { SeatRow } from "@seatd/protocol/verb-results-roster";
import { seatRow as row } from "./_seat-row.ts";
import { countsOf, placedSeatsOf, seatGroupsOf, sortedSeats } from "./roster-groups.policy.ts";

const HOME = "/home/u";

const PLACES: ReadonlyMap<string, FolderPlace> = new Map<string, FolderPlace>([
  ["/src/w", { kind: "repository", folder: "/src/w", origin: "git@github.com:acme/w.git", checkout: "main" }],
  ["/home/u/plain", { kind: "repository", folder: "/home/u/plain", origin: undefined, checkout: "0123abc" }],
  [
    "/home/u/odd",
    { kind: "repository", folder: "/home/u/odd", origin: "https://x.invalid/one", checkout: undefined },
  ],
  ["/tmp/loose", { kind: "outside" }],
  ["/locked", { kind: "unknown" }],
]);

function placed(rows: readonly SeatRow[]): ReturnType<typeof placedSeatsOf> {
  return placedSeatsOf({ rows, places: PLACES, home: HOME });
}

describe("where each seat is grouped", () => {
  test("a repository by its origin's owner/name, else by its folder from ~, and work by label, else checkout", () => {
    const [named, plain, odd, labelled] = placed([
      row("a", { workDir: "/src/w" }),
      row("b", { workDir: "/home/u/plain" }),
      row("c", { workDir: "/home/u/odd" }),
      row("d", { workDir: "/src/w", work: "rel-2", group: "pool" }),
    ]);
    expect([named?.repo, named?.work, named?.group]).toEqual(["acme/w", "main", "no group"]);
    expect([plain?.repo, plain?.work]).toEqual(["~/plain", "0123abc"]);
    expect([odd?.repo, odd?.work]).toEqual(["~/odd", "none"]);
    expect([labelled?.repo, labelled?.work, labelled?.group]).toEqual(["acme/w", "rel-2", "pool"]);
  });

  test("a folder in no repository is under no repo with its folder, and an unread or unsent one under unknown", () => {
    const [loose, locked, older, labelled] = placed([
      row("e", { workDir: "/tmp/loose" }),
      row("f", { workDir: "/locked" }),
      row("g"),
      row("h", { work: "kept" }),
    ]);
    expect([loose?.repo, loose?.work, loose?.folder]).toEqual(["no repo", "none", "/tmp/loose"]);
    expect([locked?.repo, locked?.work, locked?.folder]).toEqual(["unknown", "unknown", undefined]);
    expect([older?.repo, older?.work]).toEqual(["unknown", "unknown"]);
    expect(labelled?.work).toBe("kept");
  });
});

describe("how the groups and seats are ordered and counted", () => {
  const seats = placed([
    row("zed", { workDir: "/src/w" }),
    row("amy", { workDir: "/src/w", hasExited: true, exitCode: 1, activity: "dead" }),
    row("bob", { workDir: "/src/w", work: "alpha", activity: "working" }),
    row("kim", { workDir: "/tmp/loose", activity: "waiting" }),
  ]);

  test("groups go by name at each level, and seats by name with the exited ones last", () => {
    const groups = seatGroupsOf(seats, ["repo", "work"]);
    expect(groups.map((group) => group.label)).toEqual(["acme/w", "no repo"]);
    expect(groups[0]?.groups.map((group) => group.label)).toEqual(["alpha", "main"]);
    expect(groups[0]?.groups[1]?.seats.map((seat) => seat.row.seat)).toEqual(["zed", "amy"]);
    expect(groups[0]?.seats.map((seat) => seat.row.seat)).toEqual(["bob", "zed", "amy"]);
    expect(seatGroupsOf(seats, [])).toEqual([]);
    expect(sortedSeats(seats).map((seat) => seat.row.seat)).toEqual(["bob", "kim", "zed", "amy"]);
  });

  test("the counts are of seats, of each activity, and of the exited", () => {
    expect(countsOf(seats)).toEqual({ seats: 4, working: 1, idle: 1, waiting: 1, unknown: 0, exited: 1 });
  });
});
