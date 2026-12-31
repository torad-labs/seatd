import { describe, expect, test } from "bun:test";
import { accepts, refusal, requiredFieldViolations } from "./_verb-result-rows.ts";
import { activityOfRow, namesHeldBy, readListResult } from "./verb-results-roster.ts";

const LAST_OUTPUT_AT_MS = 12_000;
const ACTIVE_SILENCE_MS = 4500;
const OPEN_SILENCE_MS = 9000;

/*
 * What a client reads of a `list` reply: the legacy's fields, and the ones the port appended after them, which a
 * reply from an older daemon lacks.
 */

describe("list", () => {
  test("a mixed roster keeps order and identity without leaking metadata, an assessment included, across rows", () => {
    const hostSession = "local_2c9c7404-6835-4311-8fff-b11ab2550f7c";
    const list = readListResult({
      seats: [
        { seat: "legacy", pid: 1, episodeLabel: "ep-1", exited: false, exitCode: null, signal: null },
        { seat: "ended", pid: 2, episodeLabel: null, exited: true, exitCode: 0, signal: 0 },
        { seat: "live", pid: 3, workDir: "/srv/a", group: "pool-a", activity: "working" },
        { seat: "done", pid: 4, exited: true, exitCode: 3, workDir: "/srv/b", activity: "dead" },
        { seat: "desk", pid: 5, io: "pipe", hostSession, id: "seat_42", activity: "idle" },
        { seat: "future", pid: 6, activity: "pondering", cgroup: "x" },
        { seat: "unobserved", pid: 7, activity: "working", assessedActivity: "unknown" },
        { seat: "newer", pid: 8, activity: "idle", assessedActivity: "dozing" },
      ],
      future: true,
    });
    const defaults = { activity: "unknown", isPipe: false, hasExited: false };
    const assessed = { ...defaults, assessedActivity: "unknown" };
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
          { ...assessed, seat: "unobserved", pid: 7, activity: "working" },
          { ...assessed, seat: "newer", pid: 8, activity: "idle" },
        ],
      }),
    );
    if (!list.ok) {
      throw new Error(list.error.reason);
    }
    // A row shows its own assessment, even an unknown one, and its plain activity only where it has none.
    expect(list.value.seats.map((row) => activityOfRow(row)).join(" ")).toBe(
      "unknown unknown working dead idle unknown unknown unknown",
    );
  });

  test("an empty list is valid; a missing list or an unidentified row is not", () => {
    expect<unknown>(readListResult({ seats: [] })).toEqual(accepts({ seats: [] }));
    expect<unknown>(readListResult({})).toEqual(refusal("reply has no seats"));
    expect(
      requiredFieldViolations((row) => readListResult({ seats: [row] }), { seat: "worker", pid: 1 }),
    ).toEqual([]);
    const telemetry = readListResult({
      seats: [
        { seat: "a", pid: 1, lastOutputAt: LAST_OUTPUT_AT_MS, silenceMs: ACTIVE_SILENCE_MS },
        { seat: "b", pid: 2, silenceMs: OPEN_SILENCE_MS },
      ],
    });
    expect(telemetry.ok && telemetry.value.seats[0]).toMatchObject({
      lastOutputAt: LAST_OUTPUT_AT_MS,
      silenceMs: ACTIVE_SILENCE_MS,
    });
    expect(telemetry.ok && telemetry.value.seats[1]?.lastOutputAt).toBeUndefined();
    expect(telemetry.ok && telemetry.value.seats[1]?.silenceMs).toBe(OPEN_SILENCE_MS);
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
