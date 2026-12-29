import { expect, test } from "bun:test";
import type { SeatFact } from "#features/seats/seat-facts.port.ts";
import type {
  OutputLogFailure,
  OutputLogSink,
  SeatOutputLogs,
} from "#features/seats/seat-output-log.port.ts";
import type { AbsolutePath } from "#kernel/absolute-path.ts";
import type { GridSize } from "#kernel/grid-size.ts";
import { ok, type Result } from "#kernel/result.ts";
import { createWaitSession } from "#server/extension-waits.service.ts";
import { createFleetObserver } from "../extensions/fleet/fleet-observer.service.ts";
import { until } from "./_seat-world.ts";
import { createMemoryCore } from "./server-world/memory-core.memory.ts";
import { createMemoryDoubles, type MemoryDoubles } from "./server-world/memory-doubles.memory.ts";
import { absolutePathOf, seatNameOf } from "./server-world/memory-names.memory.ts";

/*
 * The fleet observer hears a seat's transitions as the seat service commits them, wired as the root wires it. A spawn
 * whose bookkeeping fails after its process started answers failure: no reader may hear that seat go live or open its
 * screen. A change the registry holds is heard even when an effect after it failed.
 */

const SEAT = seatNameOf("worker-1");
const OTHER = seatNameOf("worker-2");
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

/** The doubles, with `onOpen` run before each screen opens, which a throw then keeps from opening. */
function onScreenOpening(doubles: MemoryDoubles, onOpen: () => void): MemoryDoubles {
  const { engines } = doubles;
  const create = (size: GridSize): ReturnType<typeof engines.create> => {
    onOpen();
    return engines.create(size);
  };
  return { ...doubles, engines: { ...engines, create } };
}

function observed(
  options: Parameters<typeof createMemoryCore>[1],
  onOpen: () => void = (): void => undefined,
): Observed {
  const doubles = onScreenOpening(createMemoryDoubles(undefined), onOpen);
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

test("a spawn whose bookkeeping fails after launch is never announced live, nor its screen opened", async () => {
  const { core, observer, facts } = observed(undefined, () => {
    throw new Error("the screen could not open");
  });
  const session = createWaitSession(core, () => undefined);
  const live = session.waits.seat(SEAT, (view) => view.state === "running");
  const { cursor } = observer.feed.since(undefined);
  const spawned = await core.seats.spawn(SPAWN);
  expect(spawned.ok).toBe(false);
  await until(() => core.seats.list().length === 0);
  const kinds = observer.feed.since(cursor).events.map((event) => event.kind);
  expect(kinds).not.toContain("live");
  expect(kinds.at(-1)).toBe("removed");
  expect(facts.filter((fact) => fact.kind === "screen" && fact.change === "opened")).toEqual([]);
  expect(facts.filter((fact) => fact.kind === "entered" && fact.phase === "live")).toEqual([]);
  session.end("deadline");

  expect(await live).toMatchObject({ kind: "ended", ending: "deadline" });
});

test("a failed launch is absent to waits even while its leader is still being reaped", async () => {
  let isFirst = true;
  const doubles = onScreenOpening(createMemoryDoubles({ isCapping: true }), () => {
    if (isFirst) {
      isFirst = false;
      throw new Error("the first screen could not open");
    }
  });
  const core = createMemoryCore(doubles, undefined);
  const session = createWaitSession(core, () => undefined);
  expect((await core.seats.spawn(SPAWN)).ok).toBe(false);
  const leader = doubles.launcher.processes.at(-1);
  expect(core.seats.isAlive(SEAT)).toBe(true);
  expect(core.seats.summary(SEAT)?.pid).toBe(leader?.pid);
  const first = await session.waits.seat(SEAT, () => true);
  expect(first).toMatchObject({ kind: "met", view: { state: "absent" } });
  const next = session.waits.seat(SEAT, (view) => view.state === "running");
  leader?.exit({ code: 137, signal: "SIGKILL" });
  await until(() => core.seats.summary(SEAT) === undefined);
  const launched = await core.seats.spawn(SPAWN);
  expect(launched.ok).toBe(true);
  expect(await next).toMatchObject({ kind: "met", view: { state: "running" } });
  session.end("deadline");
});

test("a failed launch that stopped another seat first leaves that seat's stop heard", async () => {
  let stop: Promise<unknown> | undefined;
  let isFirst = true;
  const doubles = onScreenOpening(createMemoryDoubles({ isCapping: true }), () => {
    if (isFirst) {
      isFirst = false;
      return;
    }
    stop = core.seats.kill(OTHER);
    throw new Error("another seat was stopped, then the screen could not open");
  });
  const core = createMemoryCore(doubles, undefined);
  const observer = createFleetObserver("epoch-1", {
    now: () => doubles.clock.now(),
    ledger: () => undefined,
  });
  core.seatChanges.subscribe(observer.fact);
  const other = await core.seats.spawn({ ...SPAWN, seat: OTHER });
  if (!other.ok) {
    throw new Error("the other seat did not start");
  }
  const { cursor } = observer.feed.since(undefined);

  expect((await core.seats.spawn(SPAWN)).ok).toBe(false);
  expect(await stop).toMatchObject({ ok: true });

  const id = core.seats.summary(OTHER)?.id;
  const changes = observer.feed.since(cursor).events.filter((event) => event.id === id);
  expect({
    matches: observer.matches(OTHER, other.value.pid),
    phases: changes.map((event) => event.kind),
  }).toEqual({
    matches: false,
    phases: ["killing"],
  });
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
  const { core, observer } = observed(undefined);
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
