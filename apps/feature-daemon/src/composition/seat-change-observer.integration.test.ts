import { expect, test } from "bun:test";
import { openFleetStore } from "#adapters/sqlite/fleet.sqlite.ts";
import { createFleetObserver } from "../extensions/fleet/fleet-observer.service.ts";
import { createTaskManager } from "../extensions/fleet/task.service.ts";
import { createMemoryCore } from "./server-world/memory-core.memory.ts";
import { createMemoryDoubles } from "./server-world/memory-doubles.memory.ts";
import { seatNameOf } from "./server-world/memory-names.memory.ts";

/*
 * The fleet observer reads each record the seat registry commits, and writes a managed seat's open prompt ending to
 * its intervention ledger on disk. That write is an observation of a change already made: a ledger that fails must
 * not stop the kill it observes, keep the seat's token alive, or keep the seat's watchers from hearing the change.
 */

/** A turn the fleet charges to a task, with one question open: a stop ends it, which the ledger records. */
const OPEN_QUESTION = { isTurnOpen: true, isMetered: true, questions: 1, approvals: 0, results: 0 } as const;
const TASK_ATTEMPT = { id: "task-1", attempt: 1 } as const;

async function spawnWorker(
  core: ReturnType<typeof createMemoryCore>,
  doubles: ReturnType<typeof createMemoryDoubles>,
): Promise<{
  readonly seat: ReturnType<typeof seatNameOf>;
  readonly child: (typeof doubles.launcher.processes)[number];
  readonly token: string;
}> {
  const seat = seatNameOf("worker-1");
  const spawned = await core.seats.spawn({
    seat,
    provider: "claude",
    workDir: undefined,
    episodeLabel: undefined,
    extraArgs: [],
    env: {},
    model: undefined,
    labels: {},
    requester: { kind: "host" },
  });
  if (!spawned.ok) {
    throw new Error(`the spawn was refused: ${spawned.error.kind}`);
  }
  const child = doubles.launcher.processes.find((candidate) => candidate.pid === spawned.value.pid);
  if (child === undefined) {
    throw new Error("the spawn started no process");
  }
  return { seat, child, token: spawned.value.token };
}

test("a kill stops the seat, revokes its token and tells its watchers when the intervention ledger fails", async () => {
  const doubles = createMemoryDoubles(undefined);
  const core = createMemoryCore(doubles, undefined);
  using store = openFleetStore(":memory:");
  const observer = createFleetObserver("epoch-1", { now: () => doubles.clock.now(), ledger: () => store });
  core.seatChanges.onRecord(observer.record);
  const { seat, child, token } = await spawnWorker(core, doubles);
  observer.meter(seat, { input: OPEN_QUESTION, owner: () => TASK_ATTEMPT, account: () => undefined });
  expect(store.interventions().map((entry) => entry.kind)).toEqual(["observed"]);
  store[Symbol.dispose]();
  expect(() => store.interventions()).toThrow();
  const { cursor } = observer.feed.since(undefined);
  expect(() =>
    observer.meter(seat, {
      input: { ...OPEN_QUESTION, approvals: 1 },
      owner: () => TASK_ATTEMPT,
      account: () => undefined,
    }),
  ).toThrow();
  const [worker] = core.seats.list();
  if (worker === undefined) {
    throw new Error("missing live worker");
  }
  const live = observer.describe(worker);
  const changes = observer.feed.since(cursor);
  let sawStop = false;
  core.seatChanges.watch(seat, () => {
    sawStop = !observer.matches(seat, child.pid);
  });

  expect(await core.seats.kill(seat)).toEqual({ ok: true, value: undefined });

  expect(child.signals).toContain("SIGKILL");
  expect(child.hasExited).toBe(true);
  expect(core.access.authenticate(token).ok).toBe(false);
  expect(sawStop).toBe(true);
  expect(live).toMatchObject({ questions: 1, approvals: 1 });
  expect(changes.events).toContainEqual(expect.objectContaining({ kind: "approvals" }));
  const failures = doubles.logger.lines().filter((line) => line.level === "error");
  expect(failures.length).toBeGreaterThan(0);
  for (const failure of failures) {
    expect(failure.message).toBe("a seat change watcher threw");
    expect(failure.fields?.error).toBeDefined();
    expect(failure.fields?.seat).toBe(seat);
  }
});

test("a result retires the live decision and wakes watchers even when its usage cannot be written", async () => {
  const doubles = createMemoryDoubles(undefined);
  const core = createMemoryCore(doubles, undefined);
  using store = openFleetStore(":memory:");
  const observer = createFleetObserver("epoch-1", { now: () => doubles.clock.now(), ledger: () => store });
  core.seatChanges.onRecord(observer.record);
  const { seat } = await spawnWorker(core, doubles);
  const [worker] = core.seats.list();
  if (worker === undefined) {
    throw new Error("missing live worker");
  }
  const tasks = createTaskManager(store);
  const request = { action: "assign", id: TASK_ATTEMPT.id, seat, goal: "build", criteria: "test" } as const;
  expect(tasks.change({ request, seatId: worker.id, now: doubles.clock.now() }).ok).toBe(true);
  const options = { owner: () => TASK_ATTEMPT, account: tasks.accountAttempt };
  observer.meter(seat, { ...options, input: OPEN_QUESTION });
  const { cursor } = observer.feed.since(undefined);
  using unavailable = openFleetStore(":memory:");
  unavailable.list();
  unavailable[Symbol.dispose]();
  const input = { ...OPEN_QUESTION, isTurnOpen: false, questions: 0, results: 1, tokens: 1 };
  const offline = createTaskManager(unavailable);
  expect(() => observer.meter(seat, { ...options, input, account: offline.accountAttempt })).toThrow();
  expect(observer.describe(worker)).toMatchObject({ questions: 0, approvals: 0, tokens: 1 });
  expect(observer.feed.since(cursor).events).toContainEqual(expect.objectContaining({ kind: "questions" }));
  const afterClosure = observer.feed.since(cursor).cursor;
  observer.meter(seat, { ...options, input });
  observer.meter(seat, { ...options, input });
  expect(store.get(TASK_ATTEMPT.id)?.task.tokens).toBe(1);
  expect(observer.feed.since(afterClosure).events.map((event) => event.kind)).toEqual(["usage"]);
  expect(observer.interventions.recent().map((entry) => entry.kind)).toEqual(["observed", "closed"]);
  await core.seats.kill(seat);
});
