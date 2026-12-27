import { expect, test } from "bun:test";
import type { WorkingFolder } from "@seatd/client/working-folder";
import { seatRow as row } from "./_seat-row.ts";
import { placedSeatsOf } from "./roster-groups.policy.ts";

const HOME = "/home/u";

const PLACES: ReadonlyMap<string, WorkingFolder> = new Map<string, WorkingFolder>([
  ["/src/w", { kind: "repository", folder: "/src/w", origin: "git@github.com:acme/w.git", checkout: "main" }],
  ["/home/u/plain", { kind: "repository", folder: "/home/u/plain", origin: undefined, checkout: "0123abc" }],
  [
    "/home/u/odd",
    { kind: "repository", folder: "/home/u/odd", origin: "https://x.invalid/one", checkout: undefined },
  ],
  ["/tmp/loose", { kind: "outside" }],
  ["/locked", { kind: "unknown" }],
]);

test("a mixed roster keeps repository, loose and unobserved folders distinct and honors explicit labels", () => {
  const rows = [
    row("a", { workDir: "/src/w" }),
    row("b", { workDir: "/home/u/plain" }),
    row("c", { workDir: "/home/u/odd" }),
    row("d", { workDir: "/src/w", work: "rel-2", group: "pool" }),
    row("e", { workDir: "/tmp/loose" }),
    row("f", { workDir: "/locked" }),
    row("g"),
    row("h", { work: "kept" }),
  ];
  const placed = placedSeatsOf({ rows, places: PLACES, home: HOME });
  expect(
    placed.map(({ row: entry, repo, work, group, folder }) => [entry.seat, repo, work, group, folder]),
  ).toEqual([
    ["a", "acme/w", "main", "no group", undefined],
    ["b", "~/plain", "0123abc", "no group", undefined],
    ["c", "~/odd", "none", "no group", undefined],
    ["d", "acme/w", "rel-2", "pool", undefined],
    ["e", "no repo", "none", "no group", "/tmp/loose"],
    ["f", "unknown", "unknown", "no group", undefined],
    ["g", "unknown", "unknown", "no group", undefined],
    ["h", "unknown", "kept", "no group", undefined],
  ]);
});
