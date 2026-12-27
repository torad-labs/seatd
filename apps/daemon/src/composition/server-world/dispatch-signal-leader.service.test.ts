import { describe, expect, test } from "bun:test";
import { createProcessSignalsMemory, type ProcessSignalsMemory } from "@seatd/host/process-signals.memory";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { attached, type Harness, harness, refusalOf, replyOf } from "./_dispatch-world.ts";

/*
 * `signalLeader` through the real dispatcher and the real seat service, on a memory host where each process the
 * launcher starts is a life of its pid: what the daemon itself answers, whatever became of the signal.
 */

const SEAT = "builder-a";
const TERM: JsonObject = { seat: SEAT, signal: "SIGTERM" };

interface Running {
  readonly world: Harness;
  readonly lives: ProcessSignalsMemory;
  readonly pid: number;
}

async function runningSeat(): Promise<Running> {
  const lives = createProcessSignalsMemory();
  const world = harness({ lives });
  const { spawned } = await world.features.spawnSeat(SEAT);
  return { world, lives, pid: spawned.pid };
}

describe("signalLeader answers what became of the signal, from the daemon", () => {
  test("only a valid, authorized request to the recorded process life may send a signal", async () => {
    const { world, lives, pid } = await runningSeat();
    expect(refusalOf(await world.run("signalLeader", { seat: "nobody", signal: "SIGTERM" })).code).toBe(
      "UNKNOWN_SEAT",
    );
    expect(refusalOf(await world.as(attached).run("signalLeader", TERM)).code).toBe("PRINCIPAL_DENIED");
    expect(refusalOf(await world.run("signalLeader", { seat: SEAT, signal: "SIGSTOP" })).code).toBe(
      "MALFORMED",
    );
    expect(lives.sent).toEqual([]);
    expect(replyOf(await world.run("signalLeader", TERM))).toEqual({
      seat: SEAT,
      signal: "SIGTERM",
      delivery: "sent",
    });
    expect(lives.sent).toEqual([{ target: "process", id: pid, signal: "SIGTERM" }]);
    lives.end(pid);

    expect(replyOf(await world.run("signalLeader", TERM)).delivery).toBe("gone");
    expect(lives.sent).toEqual([{ target: "process", id: pid, signal: "SIGTERM" }]);
    lives.run(pid);

    expect(replyOf(await world.run("signalLeader", TERM)).delivery).toBe("gone");
    expect(lives.sent).toEqual([{ target: "process", id: pid, signal: "SIGTERM" }]);
  });

  test("unknown when the host cannot say which process has the number, and nothing is sent", async () => {
    const { world, lives, pid } = await runningSeat();
    lives.obscure(pid);

    expect(replyOf(await world.run("signalLeader", TERM)).delivery).toBe("unknown");
    expect(lives.sent).toEqual([]);
  });

  test("unknown where the host reads no life for the leader at all", async () => {
    const world = harness();
    await world.features.spawnSeat(SEAT);

    expect(replyOf(await world.run("signalLeader", TERM)).delivery).toBe("unknown");
  });
});
