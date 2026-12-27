import { describe, expect, test } from "bun:test";
import { createProcessSignalsMemory } from "@seatd/host/process-signals.memory";
import { REFUSAL_REASON } from "@seatd/protocol/error-codes";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { DispatchOutcome } from "#server/dispatch.service.ts";
import { builder, type Harness, harness, host, refusalOf, settle } from "./_dispatch-world.ts";

/*
 * A spawn of a name whose seat was just stopped. A stop answers before the process's end is seen, so the spawn waits
 * for that end instead of telling its caller that the seat they stopped still runs.
 */

const EXIT_SEEN_AFTER_MS = 300;
/** Longer than the old timeout for a seat stopped by another caller. */
const SLOW_EXIT_MS = 35_000;
const SPAWN: JsonObject = { seat: builder, provider: "claude" };
const SEAT: JsonObject = { seat: builder };

/** Every verb that starts a seat once the one before it has ended, and whether it ends that one itself. */
const STARTS: readonly { readonly verb: string; readonly args: JsonObject; readonly isEndingIt: boolean }[] =
  [
    { verb: "spawn", args: SPAWN, isEndingIt: false },
    { verb: "start", args: SEAT, isEndingIt: false },
    { verb: "resume", args: SEAT, isEndingIt: false },
    { verb: "restart", args: SEAT, isEndingIt: true },
    { verb: "respawn", args: SEAT, isEndingIt: true },
  ];

/** A seat that was stopped, and whose process has not been seen to end. */
async function stoppedSeat(): Promise<{ readonly world: Harness; end(): void }> {
  const world = harness({ isCapping: true });
  const { process } = await world.features.spawnSeat(builder);
  await world.run("kill", { seat: builder });
  return { world, end: (): void => process.exit({ code: 137, signal: "SIGKILL" }) };
}

test("a seat asked for right after a stop comes up once the stopped one has ended", async () => {
  const { world, end } = await stoppedSeat();
  world.features.clock.setTimer(EXIT_SEEN_AFTER_MS, end);
  const answer = await world.features.drive(world.run("spawn", SPAWN));
  expect(answer).toMatchObject({ kind: "reply", result: { seat: builder } });
  expect(world.features.seats.isAlive(builder)).toBe(true);
});

test("spawn waits through a slow exit without replacing a live owner", async () => {
  const { world, end } = await stoppedSeat();
  world.features.clock.setTimer(SLOW_EXIT_MS, end);
  const started = await world.features.drive(world.run("spawn", SPAWN));
  expect(started).toMatchObject({ kind: "reply", result: { seat: builder } });
  expect(world.features.launcher.processes).toHaveLength(2);

  const running = harness({ isCapping: true });
  await running.features.spawnSeat(builder);
  expect(refusalOf(await running.run("spawn", SPAWN)).reason).toBe(`seat already spawned: ${builder}`);
});

test("a restart or respawn starts the seat it ended however long that seat takes to leave", async () => {
  for (const { verb, args } of STARTS.filter(({ isEndingIt }) => isEndingIt)) {
    const world = harness({ isCapping: true });
    await world.run("declare", { seat: builder, provider: "claude", workDir: "/x" });
    const { process } = await world.features.spawnSeat(builder);
    world.features.clock.setTimer(SLOW_EXIT_MS, () => process.exit({ code: 137, signal: "SIGKILL" }));
    const answer = await world.features.drive(world.run(verb, args));
    expect(answer, verb).toMatchObject({ kind: "reply", result: { seat: builder } });
    expect(world.features.launcher.processes, verb).toHaveLength(2);
    expect(world.features.seats.isAlive(builder), verb).toBe(true);
  }
});

describe("a stop asked for while a launch waits for the seat before it", () => {
  for (const { verb, args, isEndingIt } of STARTS) {
    for (const stop of ["stop", "kill"]) {
      test(`${stop} ends a waiting ${verb}: the seat stays down, and its caller hears it was stopped`, async () => {
        const world = harness({ isCapping: true });
        await world.run("declare", { seat: builder, provider: "claude", workDir: "/x" });
        const { process } = await world.features.spawnSeat(builder);
        if (!isEndingIt) {
          await world.run("stop", SEAT);
        }
        const asked = world.run(verb, args);
        await settle();
        expect(world.features.launcher.processes).toHaveLength(1);

        expect(await world.features.drive(world.run(stop, SEAT))).toEqual({
          kind: "reply",
          result: { killed: true },
        });
        process.exit({ code: 137, signal: "SIGKILL" });
        const refusal = refusalOf(await world.features.drive(asked));

        expect(refusal.reason).toContain(REFUSAL_REASON.stoppedWhileWaiting);
        expect(world.features.seats.isAlive(builder)).toBe(false);
        expect(world.features.launcher.processes).toHaveLength(1);
      });
    }
  }
});

test("a launch whose caller disconnects while it waits starts nothing", async () => {
  for (const { verb, args } of STARTS.filter(({ isEndingIt }) => !isEndingIt)) {
    const { world, end } = await stoppedSeat();
    await world.run("declare", { seat: builder, provider: "claude", workDir: "/x" });
    const connection = new AbortController();
    const asked: Promise<DispatchOutcome> = world.dispatcher.execute({
      principal: host,
      verb,
      args,
      connectionLost: connection.signal,
    });
    await settle();
    connection.abort();
    end();
    expect(refusalOf(await world.features.drive(asked)).reason, verb).toContain("the caller disconnected");
    expect(world.features.launcher.processes, verb).toHaveLength(1);
  }
});

test("the quiesce ends every launch that waits, so none holds it", async () => {
  for (const { verb, args, isEndingIt } of STARTS) {
    const world = harness({ isCapping: true });
    await world.run("declare", { seat: builder, provider: "claude", workDir: "/x" });
    await world.features.spawnSeat(builder);
    if (!isEndingIt) {
      await world.run("stop", SEAT);
    }
    const asked = world.run(verb, args);
    await settle();
    const { now } = world.features.clock;
    const before = now();
    world.features.seats.endWaits();
    expect(refusalOf(await asked).reason, verb).toContain("shutting down");
    expect(now(), verb).toBe(before);
  }
});

test("a stopped seat whose process has ended with nobody told gives its name to the next spawn at once", async () => {
  const world = harness({ isCapping: true, lives: createProcessSignalsMemory() });
  await world.features.spawnSeat(builder);
  await world.run("stop", SEAT);
  expect(world.features.seats.isAlive(builder)).toBe(true);
  expect(await world.run("spawn", SPAWN)).toMatchObject({ kind: "reply", result: { seat: builder } });
});
