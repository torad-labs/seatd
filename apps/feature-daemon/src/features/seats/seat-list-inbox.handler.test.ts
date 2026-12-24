import { expect, test } from "bun:test";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import { readListResult, type SeatRow } from "@seatd/protocol/verb-results-roster";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { runList, type SeatListPorts } from "./seat-list.handler.ts";
import type { SeatSummary } from "./seat-service-deps.port.ts";

// A list row shows where its seat's turn inbox is (item ti-roster-field), and which state the daemon assessed.

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`test seat name ${raw} is not canonical`);
  }
  return parsed.value;
}

function summaryOf(raw: string, options: { readonly isPipe?: boolean } = {}): SeatSummary {
  const name = seatNamed(raw);
  return {
    seat: name,
    name,
    pid: 4242,
    scope: undefined,
    episodeLabel: undefined,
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
  const reply: VerbReply = await runList({ features, principal: { kind: "host" } });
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
  const seats = [renamed, summaryOf("pipe-b", { isPipe: true })];
  const features: SeatListPorts = {
    seats: { list: () => seats },
    status: {
      listedActivitiesOf: (names: readonly SeatName[]) =>
        Promise.resolve(
          names.map((name) => {
            if (name === launched) {
              return { reported: "idle" as const, assessed: undefined, hasChangedScope: false };
            }
            return { reported: "working" as const, assessed: "unknown" as const, hasChangedScope: false };
          }),
        ),
    },
  };
  const sockets = new Map<string, string>([["review-a", "/root/inbox/review-a.sock"]]);
  const rows = await rowsOf({ ...features, inboxOf: (name: SeatName) => sockets.get(name) });
  expect(rows[1]).toMatchObject({ seat: "pipe-b", isPipe: true });
  expect(rows[1]?.inbox).toBeUndefined();
  expect(rows[0]?.assessedActivity).toBeUndefined();
  expect(rows[0]).toMatchObject({
    seat: "review-a",
    launchedAs: launched,
    inbox: "/root/inbox/review-a.sock",
    activity: "idle",
  });
  expect(rows[1]).toMatchObject({ activity: "working", assessedActivity: "unknown" });

  const withoutSockets = await rowsOf(features);
  expect(withoutSockets[0]?.inbox).toBeUndefined();
  expect(withoutSockets[1]).toEqual(rows[1]);
});
