import { expect, test } from "bun:test";
import { createFleetObserver } from "../extensions/fleet/fleet-observer.service.ts";
import { until } from "./_seat-world.ts";
import { createMemoryCore } from "./server-world/memory-core.memory.ts";
import { createMemoryDoubles } from "./server-world/memory-doubles.memory.ts";
import { seatNameOf } from "./server-world/memory-names.memory.ts";

/*
 * The fleet observer hears a seat's transitions as the seat service commits them, wired as the root wires it. A spawn
 * whose bookkeeping fails after its process started answers failure: no reader may hear that seat go live.
 */

const SEAT = seatNameOf("worker-1");
const SPAWN = {
  seat: SEAT,
  provider: "claude",
  workDir: undefined,
  episodeLabel: undefined,
  extraArgs: [],
  env: {},
  model: undefined,
  labels: {},
  requester: { kind: "host" },
} as const;

function observedCore(
  extensions: Parameters<typeof createMemoryCore>[1],
): readonly [ReturnType<typeof createMemoryCore>, ReturnType<typeof createFleetObserver>] {
  const doubles = createMemoryDoubles(undefined);
  const core = createMemoryCore(doubles, extensions);
  const observer = createFleetObserver("epoch-1", {
    now: () => doubles.clock.now(),
    ledger: () => undefined,
  });
  core.seatChanges.subscribe(observer.fact);
  return [core, observer];
}

test("a spawn whose bookkeeping fails after launch is never announced live", async () => {
  const [core, observer] = observedCore({
    episodeExtensions: {
      opened: () => {
        throw new Error("the extension could not open the episode");
      },
    },
  });
  const { cursor } = observer.feed.since(undefined);
  const spawned = await core.seats.spawn(SPAWN);
  expect(spawned.ok).toBe(false);
  await until(() => core.seats.list().length === 0);
  const kinds = observer.feed.since(cursor).events.map((event) => event.kind);
  expect(kinds).not.toContain("live");
  expect(kinds.at(-1)).toBe("removed");
});

test("a spawn that succeeds is announced live once, under the episode it opened", async () => {
  const [core, observer] = observedCore(undefined);
  const { cursor } = observer.feed.since(undefined);
  const spawned = await core.seats.spawn(SPAWN);
  expect(spawned.ok).toBe(true);
  const [worker] = core.seats.list();
  if (worker === undefined) {
    throw new Error("missing live worker");
  }
  const live = observer.feed.since(cursor).events.filter((event) => event.kind === "live");
  expect(live.map((event) => event.id)).toEqual([observer.describe(worker).id]);
  expect(live.map((event) => event.id)).not.toEqual([SEAT]);
});
