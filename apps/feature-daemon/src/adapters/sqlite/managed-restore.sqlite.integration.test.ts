import { expect, test } from "bun:test";
import type { ManagedRestore } from "@seatd/protocol/managed-restore.types";
import { parseSeatName } from "#kernel/seat-name.ts";
import type { Registration } from "../../extensions/fleet/managed.port.ts";
import { openFleetStore } from "./fleet.sqlite.ts";

/* What the store keeps of a managed launch that comes back: its lost episodes, its name, and an end that is final. */

const launchKey = "key";
const ARMED: ManagedRestore = { state: "armed", starts: 1, limit: 3 };
const ENDED: ManagedRestore = { ...ARMED, state: "ended", reason: "it was retired" };

function episode(source: string, receipt: Partial<Registration["receipt"]> = {}): Registration {
  const seat = parseSeatName("brain");
  if (!seat.ok) {
    throw new Error("a bad seat name");
  }
  const session = "run:brain";
  const template = { id: "t", workspace: "shared", cwd: "/tmp", argv: ["cat"], adapter: "raw" } as const;
  return {
    request: { op: "launch", launchKey, session, seat: seat.value, restore: true, template },
    owner: { kind: "host" },
    seat: seat.value,
    source,
    receipt: {
      launchKey,
      session,
      seat: seat.value,
      source,
      directory: `/tmp/${source}`,
      cwd: "/tmp",
      declaration: "t",
      status: "exited",
      restore: ARMED,
      ...receipt,
    },
  };
}

test("a lost episode is read by its origin and its source once another took its place", () => {
  using store = openFleetStore(":memory:");
  const first = episode("one", { origin: "seat_1" });
  const second = episode("two", { origin: "seat_2" });
  store.saveLaunch(first);
  store.succeed(first, episode("two", { status: "reserved" }));
  store.saveLaunch(second);
  store.succeed(second, episode("three", { status: "reserved" }));
  expect(store.launch(launchKey)?.source).toBe("three");
  expect(store.origin("seat_1")).toMatchObject({ source: "one", receipt: { status: "settled" } });
  expect(store.origin("seat_2")?.source).toBe("two");
  expect(store.earlier(launchKey).map(({ source }) => source)).toEqual(["two", "one"]);
  // A step that still holds a lost episode changes nothing.
  expect(() => store.saveLaunch(first)).toThrow("later episode");
  expect(store.openLaunches().map(({ source }) => source)).toEqual(["three"]);
});

test("a launch keeps its seat until it never comes back, and that end outlasts a step begun before it", () => {
  using store = openFleetStore(":memory:");
  store.saveLaunch(episode("one", { status: "settled" }));
  expect(store.openLaunches()).toHaveLength(1);
  store.saveLaunch(episode("one", { status: "settled", restore: ENDED }));
  expect(store.openLaunches()).toEqual([]);
  store.saveLaunch(episode("one", { status: "failed", restore: ARMED }));
  expect(store.launch(launchKey)?.receipt).toMatchObject({ status: "failed", restore: ENDED });
  expect(store.openLaunches()).toEqual([]);
});
