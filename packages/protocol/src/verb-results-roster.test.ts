import { describe, expect, test } from "bun:test";
import { accepts, type Row, refusal, runRows } from "./_verb-result-rows.ts";
import { namesHeldBy, readListResult } from "./verb-results-roster.ts";

/*
 * What a client reads of a `list` reply (09-wire-protocol.md): the legacy's fields, and the ones the port
 * appended after them, which a reply from an older daemon lacks.
 */

/** Each `list` reply and what the reader makes of it, an older daemon's included. */
const LIST_ROWS: readonly Row[] = [
  { name: "no seats", result: { seats: [] }, expected: accepts({ seats: [] }) },
  {
    name: "an older daemon's live seat and exited one, which say nothing of where they work or what they do",
    result: {
      seats: [
        { seat: "builder-a", pid: 1, episodeLabel: "ep-1", exited: false, exitCode: null, signal: null },
        { seat: "builder-b", pid: 2, episodeLabel: null, exited: true, exitCode: 0, signal: 0 },
      ],
    },
    expected: accepts({
      seats: [
        {
          seat: "builder-a",
          pid: 1,
          episodeLabel: "ep-1",
          hasExited: false,
          exitCode: undefined,
          signal: undefined,
          workDir: undefined,
          group: undefined,
          activity: "unknown",
          isPipe: false,
        },
        {
          seat: "builder-b",
          pid: 2,
          episodeLabel: undefined,
          hasExited: true,
          exitCode: 0,
          signal: 0,
          workDir: undefined,
          group: undefined,
          activity: "unknown",
          isPipe: false,
        },
      ],
    }),
  },
  {
    name: "a seat's folder, group and activity, appended after the legacy's fields",
    result: {
      seats: [
        {
          seat: "builder-a",
          pid: 1,
          exited: false,
          workDir: "/srv/a",
          group: "pool-a",
          activity: "working",
        },
        { seat: "builder-b", pid: 2, exited: true, exitCode: 3, workDir: "/srv/b", activity: "dead" },
      ],
    },
    expected: accepts({
      seats: [
        {
          seat: "builder-a",
          pid: 1,
          episodeLabel: undefined,
          hasExited: false,
          exitCode: undefined,
          signal: undefined,
          workDir: "/srv/a",
          group: "pool-a",
          activity: "working",
          isPipe: false,
        },
        {
          seat: "builder-b",
          pid: 2,
          episodeLabel: undefined,
          hasExited: true,
          exitCode: 3,
          signal: undefined,
          workDir: "/srv/b",
          group: undefined,
          activity: "dead",
          isPipe: false,
        },
      ],
    }),
  },
  {
    name: "an activity a newer daemon added reads as unknown, and the row is still read",
    result: {
      seats: [{ seat: "builder-a", pid: 1, exited: false, workDir: "/srv/a", activity: "pondering" }],
    },
    expected: accepts({
      seats: [
        {
          seat: "builder-a",
          pid: 1,
          episodeLabel: undefined,
          hasExited: false,
          exitCode: undefined,
          signal: undefined,
          workDir: "/srv/a",
          group: undefined,
          activity: "unknown",
          isPipe: false,
        },
      ],
    }),
  },
  {
    name: "a pipe seat's row, whose program keeps its caller's input and output",
    result: { seats: [{ seat: "desk", pid: 7, exited: false, activity: "idle", io: "pipe" }] },
    expected: accepts({
      seats: [
        {
          seat: "desk",
          pid: 7,
          episodeLabel: undefined,
          hasExited: false,
          exitCode: undefined,
          signal: undefined,
          workDir: undefined,
          group: undefined,
          activity: "idle",
          isPipe: true,
        },
      ],
    }),
  },
  {
    name: "a pipe seat a Claude Desktop session started, which names that session",
    result: {
      seats: [
        {
          seat: "desk",
          pid: 7,
          exited: false,
          activity: "idle",
          io: "pipe",
          hostSession: "local_2c9c7404-6835-4311-8fff-b11ab2550f7c",
        },
      ],
    },
    expected: accepts({
      seats: [
        {
          seat: "desk",
          pid: 7,
          episodeLabel: undefined,
          hasExited: false,
          exitCode: undefined,
          signal: undefined,
          workDir: undefined,
          group: undefined,
          activity: "idle",
          isPipe: true,
          hostSession: "local_2c9c7404-6835-4311-8fff-b11ab2550f7c",
        },
      ],
    }),
  },
  {
    name: "a seat renamed while it runs, which still holds the name it was launched under",
    result: { seats: [{ seat: "seatd-dev-review", pid: 8, exited: false, launchedAs: "seatd-dev-claude" }] },
    expected: accepts({
      seats: [
        {
          seat: "seatd-dev-review",
          pid: 8,
          episodeLabel: undefined,
          hasExited: false,
          exitCode: undefined,
          signal: undefined,
          workDir: undefined,
          group: undefined,
          activity: "unknown",
          isPipe: false,
          launchedAs: "seatd-dev-claude",
        },
      ],
    }),
  },
  {
    name: "a seat's stable episode id, appended after the other fields",
    result: { seats: [{ seat: "worker-a", pid: 12, exited: false, id: "seat_42" }] },
    expected: accepts({
      seats: [
        {
          seat: "worker-a",
          pid: 12,
          episodeLabel: undefined,
          hasExited: false,
          exitCode: undefined,
          signal: undefined,
          workDir: undefined,
          group: undefined,
          activity: "unknown",
          isPipe: false,
          id: "seat_42",
        },
      ],
    }),
  },
  { name: "a reply with no seats", result: {}, expected: refusal("reply has no seats") },
  {
    name: "a row with no seat name",
    result: { seats: [{ pid: 1 }] },
    expected: refusal("reply has no seat"),
  },
];

describe("list", () => {
  runRows(readListResult, LIST_ROWS);
});

describe("the names listed seats hold", () => {
  test("a renamed seat holds both its names, so a new seat's name counts past the one it was launched under", () => {
    const listed = readListResult({
      seats: [
        { seat: "seatd-dev-review", pid: 8, exited: false, launchedAs: "seatd-dev-claude" },
        { seat: "seatd-dev-codex", pid: 9, exited: false },
      ],
    });
    if (!listed.ok) {
      throw new Error("the list did not read");
    }
    expect([...namesHeldBy(listed.value.seats)].sort()).toEqual([
      "seatd-dev-claude",
      "seatd-dev-codex",
      "seatd-dev-review",
    ]);
  });
});
