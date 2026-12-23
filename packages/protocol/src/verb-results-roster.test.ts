import { describe, expect, test } from "bun:test";
import { accepts, refusal, requiredFieldViolations } from "./_verb-result-rows.ts";
import { namesHeldBy, readListResult } from "./verb-results-roster.ts";

/*
 * What a client reads of a `list` reply (09-wire-protocol.md): the legacy's fields, and the ones the port
 * appended after them, which a reply from an older daemon lacks.
 */

describe("list", () => {
  test("a mixed roster keeps order and identity without leaking metadata across rows", () => {
    const hostSession = "local_2c9c7404-6835-4311-8fff-b11ab2550f7c";
    const list = readListResult({
      seats: [
        { seat: "legacy", pid: 1, episodeLabel: "ep-1", exited: false, exitCode: null, signal: null },
        { seat: "ended", pid: 2, episodeLabel: null, exited: true, exitCode: 0, signal: 0 },
        { seat: "live", pid: 3, workDir: "/srv/a", group: "pool-a", activity: "working" },
        { seat: "done", pid: 4, exited: true, exitCode: 3, workDir: "/srv/b", activity: "dead" },
        { seat: "desk", pid: 5, io: "pipe", hostSession, id: "seat_42", activity: "idle" },
        { seat: "future", pid: 6, activity: "pondering", cgroup: "x" },
      ],
      future: true,
    });
    const defaults = { activity: "unknown", isPipe: false, hasExited: false };
    expect<unknown>(list).toEqual(
      accepts({
        seats: [
          { ...defaults, seat: "legacy", pid: 1, episodeLabel: "ep-1" },
          { ...defaults, seat: "ended", pid: 2, hasExited: true, exitCode: 0, signal: 0 },
          { ...defaults, seat: "live", pid: 3, workDir: "/srv/a", group: "pool-a", activity: "working" },
          {
            ...defaults,
            seat: "done",
            pid: 4,
            hasExited: true,
            exitCode: 3,
            workDir: "/srv/b",
            activity: "dead",
          },
          { ...defaults, seat: "desk", pid: 5, isPipe: true, hostSession, id: "seat_42", activity: "idle" },
          { ...defaults, seat: "future", pid: 6 },
        ],
      }),
    );
  });

  test("an empty list is valid; a missing list or an unidentified row is not", () => {
    expect<unknown>(readListResult({ seats: [] })).toEqual(accepts({ seats: [] }));
    expect<unknown>(readListResult({})).toEqual(refusal("reply has no seats"));
    expect(
      requiredFieldViolations((row) => readListResult({ seats: [row] }), { seat: "worker", pid: 1 }),
    ).toEqual([]);
  });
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
