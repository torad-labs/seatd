import { describe, expect, test } from "bun:test";
import type { SpawnedSeat } from "#features/seats/seat.service.ts";
import { PIPE_GONE_AFTER_MS, PIPE_HOLD_MS } from "#features/seats/seat-pipe-input.service.ts";
import type { PipeControlCapabilityName, PipeTakeResult } from "#features/seats/seat-pipe-input.types.ts";
import type { Result } from "#kernel/result.ts";
import { type Planned, SEAT, settle, started } from "./_pipe-seat-world.ts";
import { createSeatWorld, type SeatWorld, spawnRequest, until } from "./_seat-world.ts";
import { NATURAL_EXIT } from "./_seats-fixtures.ts";

/*
 * A Claude Desktop session's launcher shows the seats its program starts as the session's tasks. It is told on its
 * held `pipeInput` ask the moment one of them begins, changes activity or ends, so it reads the roster then, never
 * on a clock (32-pipe-seats.md). Over the real seat service, with the host in memory; the clock moves only where a test
 * lets a hold run out, so any other ask answered here was answered by the news.
 */

const HELD = "held";

const CHILD = "desk-1-helper";
/** The pid of the process Desktop starts under the seat once the first has ended. */
const NEXT_PID = 7200;

type Answer = Result<PipeTakeResult, string>;

function ask(
  world: SeatWorld,
  seat: Planned,
  capabilities: readonly PipeControlCapabilityName[],
  how: { readonly isControlReport?: true; readonly connectionLost?: AbortSignal } = {},
): Promise<Answer> {
  return world.seats.pipes.inputs.takeInput(seat.plan.seat, {
    token: seat.plan.token,
    written: undefined,
    capabilities,
    ...how,
  });
}

/** A launcher that asked for the news, whose ask has run out, so it holds none when a child starts. */
async function askedAndLetGo(world: SeatWorld, desk: Planned): Promise<void> {
  const first = ask(world, desk, ["child-seats-changed"]);
  world.clock.advance(PIPE_HOLD_MS);
  await first;
}

const NOTHING: Answer = { ok: true, value: { next: undefined } };

/** The ask's answer if it came by now, or `held`. */
async function answerNow(asked: Promise<Answer>): Promise<Answer | typeof HELD> {
  await settle();
  return await Promise.race([asked, Promise.resolve<typeof HELD>(HELD)]);
}

function startChild(world: SeatWorld, requester: "parent" | "host"): Promise<SpawnedSeat> {
  if (requester === "host") {
    return world.spawned(spawnRequest(CHILD, { requester: { kind: "host" } }));
  }
  return world.spawned(spawnRequest(CHILD, { requester: { kind: "seat", seat: SEAT } }));
}

const TOLD: Answer = { ok: true, value: { next: undefined, childSeatsChanged: true } };

describe("a pipe seat's launcher that shows its program's seats", () => {
  test("hears a child's start, changed activity and exit once each", async () => {
    const world = createSeatWorld({ isCapping: true });
    const desk = await started(world);
    const first = ask(world, desk, ["child-seats-changed"]);
    expect(await answerNow(first)).toBe(HELD);
    const unrelated = await startChild(world, "host");
    expect(await answerNow(first)).toBe(HELD);
    world.processOf(unrelated).exit(NATURAL_EXIT);
    await until(() => !world.seats.isAlive(unrelated.seat));
    expect(await answerNow(first)).toBe(HELD);
    const child = await startChild(world, "parent");
    expect(await answerNow(first)).toEqual(TOLD);
    world.events.activityChanged(child.seat, "idle");
    expect(await answerNow(ask(world, desk, ["child-seats-changed"]))).toEqual(TOLD);
    const quiet = ask(world, desk, ["child-seats-changed"]);
    world.events.activityChanged(child.seat, "idle");
    expect(await answerNow(quiet)).toBe(HELD);
    world.processOf(child).exit(NATURAL_EXIT);
    expect(await answerNow(quiet)).toEqual(TOLD);
  });
});

describe("news kept for a launcher", () => {
  test("after a long disconnect only a capable readable poll consumes news, never an aborted ask or report", async () => {
    const world = createSeatWorld({ isCapping: true });
    const desk = await started(world);
    await askedAndLetGo(world, desk);
    world.clock.advance(PIPE_GONE_AFTER_MS);
    await startChild(world, "parent");
    const report = ask(world, desk, ["child-seats-changed"], { isControlReport: true });
    expect(await answerNow(report)).toEqual(NOTHING);
    const lost = AbortSignal.abort();
    expect(await answerNow(ask(world, desk, ["child-seats-changed"], { connectionLost: lost }))).toEqual(
      NOTHING,
    );
    const incapable = ask(world, desk, ["answer-question"]);
    expect(await answerNow(incapable)).toBe(HELD);
    world.clock.advance(PIPE_HOLD_MS);
    expect(await incapable).toEqual(NOTHING);
    expect(await answerNow(ask(world, desk, ["child-seats-changed"]))).toEqual(TOLD);
    expect(await answerNow(ask(world, desk, ["child-seats-changed"]))).toBe(HELD);
  });
});

describe("news kept for a launcher goes only to an ask of its own process that asks for it", () => {
  test("an incapable poll neither hears nor consumes new or pending changes", async () => {
    const world = createSeatWorld({ isCapping: true });
    const desk = await started(world);
    const first = ask(world, desk, ["answer-question"]);
    await startChild(world, "parent");
    expect(await answerNow(first)).toBe(HELD);
    world.clock.advance(PIPE_HOLD_MS);
    expect(await first).toEqual(NOTHING);
    expect(await answerNow(ask(world, desk, ["child-seats-changed"]))).toEqual(TOLD);
  });

  test("is kept when the connection of the ask it would have answered is lost as it comes", async () => {
    const world = createSeatWorld({ isCapping: true });
    const desk = await started(world);
    const child = await startChild(world, "parent");
    expect(await answerNow(ask(world, desk, ["child-seats-changed"]))).toEqual(TOLD);
    const connection = new AbortController();
    const held = ask(world, desk, ["child-seats-changed"], { connectionLost: connection.signal });
    expect(await answerNow(held)).toBe(HELD);
    // The news answers the held ask, and its connection is gone before the answer is written.
    world.events.activityChanged(child.seat, "idle");
    connection.abort();
    expect(await held).toEqual(NOTHING);
    expect(await answerNow(ask(world, desk, ["child-seats-changed"]))).toEqual(TOLD);
  });

  test("is not sent to the next process under the seat", async () => {
    const world = createSeatWorld({ isCapping: true });
    const desk = await started(world);
    await askedAndLetGo(world, desk);
    await startChild(world, "parent");
    world.seats.pipes.report(desk.plan.seat, {
      token: desk.plan.token,
      event: { kind: "exited", exit: { code: 0, signal: undefined } },
    });
    await until(() => world.seats.summary(desk.plan.seat) === undefined);
    const next = await started(world, { pid: NEXT_PID });
    expect(next.plan.token).not.toBe(desk.plan.token);
    expect(await answerNow(ask(world, next, ["child-seats-changed"]))).toBe(HELD);
  });
});
