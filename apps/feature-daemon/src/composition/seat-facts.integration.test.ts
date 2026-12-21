import { expect, test } from "bun:test";
import type { SeatFact } from "#features/seats/seat-facts.port.ts";
import type {
  OutputLogFailure,
  OutputLogSink,
  SeatOutputLogs,
} from "#features/seats/seat-output-log.port.ts";
import type { AbsolutePath } from "#kernel/absolute-path.ts";
import { ok, type Result } from "#kernel/result.ts";
import { createFleetObserver } from "../extensions/fleet/fleet-observer.service.ts";
import { until } from "./_seat-world.ts";
import { createMemoryCore } from "./server-world/memory-core.memory.ts";
import { createMemoryDoubles } from "./server-world/memory-doubles.memory.ts";
import { absolutePathOf, seatNameOf } from "./server-world/memory-names.memory.ts";

/*
 * The fleet observer hears a seat's transitions as the seat service commits them, wired as the root wires it. A spawn
 * whose bookkeeping fails after its process started answers failure: no reader may hear that seat go live or open its
 * screen. A change the registry holds is heard even when an effect after it failed.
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

const LOG = absolutePathOf("/srv/seatd/worker-1.log");

/** A file system whose logs open and take output, and whose every close fails as a disk gone bad does. */
const LOGS_THAT_FAIL_TO_CLOSE: SeatOutputLogs = {
  open: (path: AbsolutePath): Result<OutputLogSink, OutputLogFailure> =>
    ok({
      path,
      append: (): Result<void, OutputLogFailure> => ok(undefined),
      close: (): void => {
        throw new Error("EIO: i/o error, close");
      },
    }),
};

interface Observed {
  readonly core: ReturnType<typeof createMemoryCore>;
  readonly observer: ReturnType<typeof createFleetObserver>;
  readonly doubles: ReturnType<typeof createMemoryDoubles>;
  /** Every fact the feed published, in order. */
  readonly facts: readonly SeatFact[];
}

function observed(options: Parameters<typeof createMemoryCore>[1]): Observed {
  const doubles = createMemoryDoubles(undefined);
  const core = createMemoryCore(doubles, options);
  const observer = createFleetObserver("epoch-1", {
    now: () => doubles.clock.now(),
    ledger: () => undefined,
  });
  const facts: SeatFact[] = [];
  core.seatChanges.subscribe(observer.fact);
  core.seatChanges.subscribe((fact: SeatFact): void => {
    facts.push(fact);
  });
  return { core, observer, doubles, facts };
}

function observedCore(
  options: Parameters<typeof createMemoryCore>[1],
): readonly [ReturnType<typeof createMemoryCore>, ReturnType<typeof createFleetObserver>] {
  const { core, observer } = observed(options);
  return [core, observer];
}

test("a spawn whose bookkeeping fails after launch is never announced live, nor its screen opened", async () => {
  const { core, observer, facts } = observed({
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
  expect(facts.filter((fact) => fact.kind === "screen" && fact.change === "opened")).toEqual([]);
  expect(facts.filter((fact) => fact.kind === "entered" && fact.phase === "live")).toEqual([]);
});

test("an exit whose output log fails to close is still heard, by the fleet and by the seat's watchers", async () => {
  const { core, observer, doubles } = observed({ outputLogs: LOGS_THAT_FAIL_TO_CLOSE });
  const spawned = await core.seats.spawn({ ...SPAWN, outputLog: LOG });
  expect(spawned.ok).toBe(true);
  let watched = 0;
  core.seatChanges.watch(SEAT, (): void => {
    watched += 1;
  });
  const { cursor } = observer.feed.since(undefined);

  doubles.launcher.processes.at(-1)?.exit({ code: 1, signal: undefined });
  await until(() => watched > 0);

  expect(core.seats.list().find((row) => row.seat === SEAT)?.hasExited).toBe(true);
  expect(observer.feed.since(cursor).events.map((event) => event.kind)).toContain("settled");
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
