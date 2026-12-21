import { describe, expect, test } from "bun:test";
import type { SpawnedSeat } from "#features/seats/seat.service.ts";
import { PIPE_HOLD_MS } from "#features/seats/seat-pipe-input.service.ts";
import type { PipeControlCapabilityName, PipeTakeResult } from "#features/seats/seat-pipe-input.types.ts";
import type { Result } from "#kernel/result.ts";
import { type Planned, SEAT, settle, started } from "./_pipe-seat-world.ts";
import { createSeatWorld, type SeatWorld, spawnRequest } from "./_seat-world.ts";
import { NATURAL_EXIT } from "./_seats-fixtures.ts";

/*
 * A Claude Desktop session's launcher shows the seats its program starts as the session's tasks. It is told on its
 * held `pipeInput` ask the moment one of them begins, changes activity or ends, so it reads the roster then, never
 * on a clock (32-pipe-seats.md). Over the real seat service, with the host in memory; the clock moves only where a test
 * lets a hold run out, so any other ask answered here was answered by the news.
 */

const HELD = "held";

const CHILD = "desk-1-helper";

type Answer = Result<PipeTakeResult, string>;

function ask(
  world: SeatWorld,
  seat: Planned,
  capabilities: readonly PipeControlCapabilityName[],
): Promise<Answer> {
  return world.seats.pipes.inputs.takeInput(seat.plan.seat, {
    token: seat.plan.token,
    written: undefined,
    capabilities,
  });
}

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
  test("hears at once that a seat its program started began, and again when it ends", async () => {
    const world = createSeatWorld({ isCapping: true });
    const desk = await started(world);
    const first = ask(world, desk, ["child-seats-changed"]);
    expect(await answerNow(first)).toBe(HELD);
    const child = await startChild(world, "parent");
    expect(await answerNow(first)).toEqual(TOLD);
    const second = ask(world, desk, ["child-seats-changed"]);
    expect(await answerNow(second)).toBe(HELD);
    world.processOf(child).exit(NATURAL_EXIT);
    expect(await answerNow(second)).toEqual(TOLD);
  });

  test("hears of a change that came while it held no ask on its next ask, once", async () => {
    const world = createSeatWorld({ isCapping: true });
    const desk = await started(world);
    const first = ask(world, desk, ["child-seats-changed"]);
    world.clock.advance(PIPE_HOLD_MS);
    expect(await answerNow(first)).toEqual({ ok: true, value: { next: undefined } });
    await startChild(world, "parent");
    expect(await answerNow(ask(world, desk, ["child-seats-changed"]))).toEqual(TOLD);
    expect(await answerNow(ask(world, desk, ["child-seats-changed"]))).toBe(HELD);
  });

  test("hears of a change of activity, and not of the same activity noted again", async () => {
    const world = createSeatWorld({ isCapping: true });
    const desk = await started(world);
    const first = ask(world, desk, ["child-seats-changed"]);
    const child = await startChild(world, "parent");
    expect(await answerNow(first)).toEqual(TOLD);
    world.events.activityChanged(child.seat, "idle");
    expect(await answerNow(ask(world, desk, ["child-seats-changed"]))).toEqual(TOLD);
    const quiet = ask(world, desk, ["child-seats-changed"]);
    world.events.activityChanged(child.seat, "idle");
    expect(await answerNow(quiet)).toBe(HELD);
  });
});

describe("a launcher is not answered early", () => {
  test("when it did not say it shows its program's seats", async () => {
    const world = createSeatWorld({ isCapping: true });
    const desk = await started(world);
    const asked = ask(world, desk, ["answer-question"]);
    await startChild(world, "parent");
    expect(await answerNow(asked)).toBe(HELD);
  });

  test("for a seat its program did not start", async () => {
    const world = createSeatWorld({ isCapping: true });
    const desk = await started(world);
    const asked = ask(world, desk, ["child-seats-changed"]);
    await startChild(world, "host");
    expect(await answerNow(asked)).toBe(HELD);
  });
});
