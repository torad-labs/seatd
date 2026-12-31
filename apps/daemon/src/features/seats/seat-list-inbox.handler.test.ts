import { expect, test } from "bun:test";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import { readListResult, type SeatRow } from "@seatd/protocol/verb-results-roster";
import { seatNamed } from "#kernel/_seat-names.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { runList, type SeatListPorts } from "./seat-list.handler.ts";
import type { SeatSummary } from "./seat-service-deps.port.ts";

// A list row shows where its seat's turn inbox is (item ti-roster-field), which state the daemon assessed, and whether
// its program changed scope.

/** Seats enough, each with a label long enough, that their rows fit one frame only without their default fields. */
const LONG_ROSTER = 256;
const LONG_LABEL_LENGTH = 900;
const LAST_OUTPUT_AT_MS = 15_000;
const SILENCE_MS = 8500;

function summaryOf(
  raw: string,
  options: { readonly isPipe?: boolean; readonly episodeLabel?: string } = {},
): SeatSummary {
  const name = seatNamed(raw);
  return {
    seat: name,
    name,
    pid: 4242,
    scope: undefined,
    episodeLabel: options.episodeLabel,
    hasExited: false,
    exit: undefined,
    workDir: undefined,
    group: undefined,
    work: undefined,
    isPipe: options.isPipe === true,
    launch: undefined,
  };
}

async function rowsOf(features: SeatListPorts): Promise<readonly SeatRow[]> {
  const reply: VerbReply = await runList({
    features,
    principal: { kind: "host" },
    connectionLost: new AbortController().signal,
  });
  if (reply.kind !== "reply") {
    throw new Error("list did not reply");
  }
  const read = readListResult(reply.result);
  if (!read.ok) {
    throw new Error("list reply did not read");
  }
  return read.value.seats;
}

test("a mixed list uses displayed names for sockets and keeps each launched seat's assessment beside its row", async () => {
  const launched = seatNamed("builder-a");
  const renamed: SeatSummary = { ...summaryOf("builder-a"), name: seatNamed("review-a") };
  const exited: SeatSummary = { ...summaryOf("done"), hasExited: true, exit: { code: 0, signal: undefined } };
  const seats = [renamed, summaryOf("pipe-b", { isPipe: true }), exited];
  const idleRow = {
    reported: "idle" as const,
    assessed: undefined,
    hasChangedScope: false,
    lastOutputAt: LAST_OUTPUT_AT_MS,
    silenceMs: SILENCE_MS,
  };
  const workingRow = { ...idleRow, reported: "working" as const, assessed: "unknown" as const };
  const features: SeatListPorts = {
    seats: { list: () => seats },
    status: {
      listedActivitiesOf: (names: readonly SeatName[]) =>
        Promise.resolve(
          names.map((name) => {
            if (name === launched) {
              return idleRow;
            }
            return workingRow;
          }),
        ),
    },
  };
  const sockets = new Map<string, string>([["review-a", "/root/inbox/review-a.sock"]]);
  const rows = await rowsOf({ ...features, inboxOf: (name: SeatName) => sockets.get(name) });
  expect(rows[1]).toMatchObject({
    seat: "pipe-b",
    isPipe: true,
    activity: "working",
    assessedActivity: "unknown",
  });
  expect(rows[1]?.inbox).toBeUndefined();
  expect(rows[0]?.assessedActivity).toBeUndefined();
  expect(rows[0]).toMatchObject({
    seat: "review-a",
    launchedAs: launched,
    inbox: "/root/inbox/review-a.sock",
    activity: "idle",
    lastOutputAt: LAST_OUTPUT_AT_MS,
    silenceMs: SILENCE_MS,
  });
  expect(rows[2]?.lastOutputAt).toBeUndefined();
  expect(rows[2]?.silenceMs).toBeUndefined();

  const withoutSockets = await rowsOf(features);
  expect(withoutSockets[0]?.inbox).toBeUndefined();
  expect(withoutSockets[1]).toEqual(rows[1]);
});

test("a roster listed without its default fields still says which seat's program changed scope", async () => {
  const seats = Array.from({ length: LONG_ROSTER }, (_, index) =>
    summaryOf(`builder-${index}`, { episodeLabel: "x".repeat(LONG_LABEL_LENGTH) }),
  );
  const moved = seatNamed("builder-1");
  const rows = await rowsOf({
    seats: { list: () => seats },
    status: {
      listedActivitiesOf: (names: readonly SeatName[]) =>
        Promise.resolve(
          names.map((name) => ({ reported: "idle", assessed: "idle", hasChangedScope: name === moved })),
        ),
    },
  });
  expect(rows.filter((row) => row.kind !== undefined)).toEqual([]);
  expect(rows.filter((row) => row.hasChangedScope === true).map((row) => row.seat)).toEqual([moved]);
});
