import { describe, expect, test } from "bun:test";
import { createManualClock } from "@seatd/host/manual-clock.memory";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { TASK_KEYS } from "@seatd/protocol/task-signals";
import { seatNamed } from "#kernel/_seat-names.ts";
import { createTaskSignals } from "../../extensions/task-signals/task-signals.service.ts";
import { type Harness, harness, host, refusalOf, replyOf, settle, stringAt } from "./_dispatch-world.ts";
import { running } from "./_waits-world.ts";

/*
 * Task signals enabled on a seat whose launch has not answered. `list` and `alive` show that seat already, so enable
 * answers for the run the launch brings up, or refuses once it brings none.
 */

const SEAT = "desk-1";
const PID = 7100;
const EPISODE = "487d29fc-3979-4022-926b-ba35cc9ca1c4";
const ENABLE: JsonObject = { seat: SEAT, action: "enable", [TASK_KEYS.episode]: EPISODE, role: "worker" };
const NOT_RUNNING = { code: "UNKNOWN_SEAT", reason: "task signals require a running seat" } as const;

function signalWorld(): Harness {
  const clock = createManualClock();
  const signals = createTaskSignals(clock, { uuid: () => crypto.randomUUID() });
  return harness({ clock, extensions: [signals.extension] });
}

/** A pipe seat whose plan is out and whose caller has not reported its process yet. Returns the seat's token. */
async function starting(world: Harness): Promise<string> {
  const plan = replyOf(
    await world.run("pipeSpawn", {
      seat: SEAT,
      provider: "/bin/bash",
      workDir: "/home/m/x",
      extraArgs: [],
    }),
  );
  return stringAt(plan, "token");
}

function report(world: Harness, token: string, event: JsonObject): Promise<unknown> {
  return world.run("pipeReport", { seat: SEAT, token, ...event });
}

describe("task signals enabled while a seat is starting", () => {
  test("answer seat_live once the seat's process is reported", async () => {
    const world = signalWorld();
    const token = await starting(world);
    expect(replyOf(await world.run("list", {}))).toMatchObject({ seats: [{ seat: SEAT, pid: 0 }] });
    expect(replyOf(await world.run("alive", { seat: SEAT }))).toEqual({ alive: true });
    const enabling = running(world.run("taskSignals", ENABLE));
    await settle();
    expect(enabling.isAnswered()).toBe(false);

    await report(world, token, { event: "started", pid: PID });
    expect(replyOf(await enabling.answer)).toMatchObject({ kind: "seat_live", provenance: "observed" });
  });

  test("are refused when the launch fails, and the seat's next run starts with none", async () => {
    const world = signalWorld();
    const token = await starting(world);
    const enabling = running(world.run("taskSignals", ENABLE));
    await settle();

    await report(world, token, { event: "failed", reason: "no such program" });
    const next = await starting(world);
    expect(refusalOf(await enabling.answer)).toEqual(NOT_RUNNING);

    await report(world, next, { event: "started", pid: PID });
    expect(replyOf(await world.run("taskSignals", ENABLE))).toMatchObject({ kind: "seat_live" });
  });

  test("are not left on for a caller that goes away just as the run comes up", async () => {
    const world = signalWorld();
    const token = await starting(world);
    const connection = new AbortController();
    // Hears that the seat is live before the call does, as an observer on the caller's own connection would.
    world.features.ports.seatChanges.watch(seatNamed(SEAT), () => connection.abort());
    const enabling = world.dispatcher.execute({
      principal: host,
      verb: "taskSignals",
      args: ENABLE,
      connectionLost: connection.signal,
    });
    await settle();

    await report(world, token, { event: "started", pid: PID });
    expect(refusalOf(await enabling).reason).toContain("its connection dropped");
    expect(replyOf(await world.run("taskSignals", ENABLE))).toMatchObject({ kind: "seat_live" });
  });
});
