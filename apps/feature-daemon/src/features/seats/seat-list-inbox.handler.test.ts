import { describe, expect, test } from "bun:test";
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

function ports(
  seats: readonly SeatSummary[],
  options: { inboxOf?(name: SeatName): string | undefined } = {},
): SeatListPorts {
  return {
    seats: { list: (): readonly SeatSummary[] => seats },
    status: {
      listedActivitiesOf: (names: readonly SeatName[]) =>
        Promise.resolve(names.map(() => ({ reported: "idle" as const, assessed: undefined }))),
    },
    ...options,
  };
}

const SOCKETS = new Map<string, string>([["builder-a", "/root/inbox/builder-a.sock"]]);

/** The one socket a daemon with an inbox for builder-a alone would know. */
function inboxOfBuilderA(name: SeatName): string | undefined {
  return SOCKETS.get(name);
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

describe("a list row's inbox", () => {
  test("shows the path inboxOf answers for one seat, on that row only and last, and none without inboxOf", async () => {
    const seats = [summaryOf("builder-a"), summaryOf("pipe-b", { isPipe: true })];
    const withInbox = await rowsOf(ports(seats, { inboxOf: inboxOfBuilderA }));
    expect(withInbox[0]?.seat).toBe("builder-a");
    expect(withInbox[0]?.inbox).toBe("/root/inbox/builder-a.sock");
    expect(withInbox[1]?.inbox).toBeUndefined();

    const without = await rowsOf(ports(seats));
    expect(without[0]?.inbox).toBeUndefined();
  });

  test("a renamed seat shows the socket under the name the row shows", async () => {
    const launched = seatNamed("builder-a");
    const renamed: SeatSummary = { ...summaryOf("builder-a"), name: seatNamed("review-a") };
    const asked: SeatName[] = [];
    const rows = await rowsOf(
      ports([renamed], {
        inboxOf: (name: SeatName): string => {
          asked.push(name);
          return `/root/inbox/${name}.sock`;
        },
      }),
    );
    expect(asked).toEqual([seatNamed("review-a")]);
    expect(rows[0]).toMatchObject({
      seat: "review-a",
      launchedAs: launched,
      inbox: "/root/inbox/review-a.sock",
    });
  });
});

describe("a list row's assessed activity", () => {
  test("a seat assessed unknown lists activity working and assessedActivity unknown", async () => {
    const features: SeatListPorts = {
      seats: { list: (): readonly SeatSummary[] => [summaryOf("builder-a")] },
      status: { listedActivitiesOf: () => Promise.resolve([{ reported: "working", assessed: "unknown" }]) },
    };
    const rows = await rowsOf(features);
    expect(rows[0]?.activity).toBe("working");
    expect(rows[0]?.assessedActivity).toBe("unknown");
  });

  test("a seat the daemon took no reading of has no assessedActivity", async () => {
    const rows = await rowsOf(ports([summaryOf("builder-a")]));
    expect(rows[0]?.assessedActivity).toBeUndefined();
  });
});
