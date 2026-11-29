import { describe, expect, test } from "bun:test";
import type { WireFailure } from "@seatd/protocol/protocol-result";
import { MAX_WAIT_MS, WAIT_ANSWER_GRACE_MS } from "@seatd/protocol/waits";
import { precheckVerb } from "#server/dispatch.service.ts";
import { host, refusalOf, replyOf, settle } from "./_dispatch-world.ts";
import { DEADLINE_MS, running, waitingWorld } from "./_waits-world.ts";

/**
 * What ends a compiled-in extension verb's wait other than its condition: its deadline, its connection
 * dropping, the quiesce, and a throw (09-wire-protocol.md, Waiting verbs).
 */

/** A deadline in range that is not a whole number of milliseconds. */
const FRACTIONAL_MS = 2.5;

describe("a waiting verb's deadline", () => {
  test("ends the wait at the deadline, and the call answers what it saw", async () => {
    const { world } = waitingWorld();
    await world.features.spawnSeat("builder-a");
    const call = running(
      world.run("probeWaitScreen", { seat: "builder-a", text: "ready>", timeoutMs: DEADLINE_MS }),
    );
    world.features.clock.advance(DEADLINE_MS - 1);
    await settle();
    expect(call.isAnswered()).toBe(false);

    world.features.clock.advance(1);
    await settle();
    expect(replyOf(await call.answer)).toEqual({ met: false, ending: "deadline" });
  });

  test("absent, is the longest wait", async () => {
    const { world } = waitingWorld();
    const call = running(world.run("waitExit", { seat: "builder-a" }));
    world.features.clock.advance(MAX_WAIT_MS - 1);
    await settle();
    expect(call.isAnswered()).toBe(false);

    world.features.clock.advance(1);
    await settle();
    expect(replyOf(await call.answer)).toEqual({
      met: false,
      ending: "deadline",
      state: "absent",
      exitCode: null,
    });
  });

  test("a call that does not answer by its deadline is refused once the grace after it has passed", async () => {
    const { world } = waitingWorld();
    const call = running(world.run("stall", { seat: "builder-a", timeoutMs: DEADLINE_MS }));
    world.features.clock.advance(DEADLINE_MS + WAIT_ANSWER_GRACE_MS - 1);
    await settle();
    expect(call.isAnswered()).toBe(false);

    world.features.clock.advance(1);
    await settle();
    expect(refusalOf(await call.answer)).toEqual({
      code: "BACKEND_DENIED",
      reason: "stall did not answer by its deadline",
    });
    await world.dispatcher.inFlightSettled();
  });
});

describe("a waiting verb's deadline argument", () => {
  test("is MALFORMED when it is not a whole number of milliseconds up to the longest wait, and nothing waits", async () => {
    const { world } = waitingWorld();
    const malformed: WireFailure = {
      code: "MALFORMED",
      reason: `timeoutMs must be a whole number of milliseconds from 0 to ${MAX_WAIT_MS}`,
    };
    for (const timeoutMs of [-1, MAX_WAIT_MS + 1, FRACTIONAL_MS, "5000"]) {
      const args = { seat: "builder-a", timeoutMs };
      expect(refusalOf(await world.run("probeWaitScreen", args))).toEqual(malformed);
      expect(
        precheckVerb({ features: world.features.ports, principal: host, verb: "probeWaitScreen", args }),
      ).toEqual(malformed);
    }
    await world.dispatcher.inFlightSettled();
  });
});

describe("a dropped connection", () => {
  test("ends a wait at once, and the call is answered with nothing anyone hears", async () => {
    const { world } = waitingWorld();
    await world.features.spawnSeat("builder-a");
    const connection = new AbortController();
    const call = running(
      world.dispatcher.execute({
        principal: host,
        verb: "probeWaitScreen",
        args: { seat: "builder-a", text: "ready>", timeoutMs: DEADLINE_MS },
        connectionLost: connection.signal,
      }),
    );
    await settle();
    expect(call.isAnswered()).toBe(false);

    connection.abort();
    expect(refusalOf(await call.answer)).toEqual({
      code: "BACKEND_DENIED",
      reason: "probeWaitScreen stopped waiting: its connection dropped",
    });
    await world.dispatcher.inFlightSettled();
  });

  test("before the call, means it never waits", async () => {
    const { world } = waitingWorld();
    const connection = new AbortController();
    connection.abort();
    const outcome = await world.dispatcher.execute({
      principal: host,
      verb: "waitExit",
      args: { seat: "builder-a" },
      connectionLost: connection.signal,
    });
    expect(refusalOf(outcome).reason).toBe("waitExit stopped waiting: its connection dropped");
  });
});

describe("the quiesce and a throw", () => {
  test("the quiesce ends every wait with its refusal, so the drain does not wait out a deadline", async () => {
    const { world } = waitingWorld();
    await world.features.spawnSeat("builder-a");
    const onScreen = running(
      world.run("probeWaitScreen", { seat: "builder-a", text: "ready>", timeoutMs: DEADLINE_MS }),
    );
    const onSeat = running(world.run("waitExit", { seat: "builder-a", timeoutMs: DEADLINE_MS }));
    await settle();

    world.dispatcher.refuseVerbs();
    await world.dispatcher.inFlightSettled();
    expect(refusalOf(await onScreen.answer)).toEqual({
      code: "BACKEND_DENIED",
      reason: "server is quiescing — probeWaitScreen stopped waiting",
    });
    expect(refusalOf(await onSeat.answer).reason).toBe("server is quiescing — waitExit stopped waiting");
    expect(refusalOf(await world.run("waitExit", { seat: "builder-a" }))).toEqual({
      code: "BACKEND_DENIED",
      reason: "server is quiesced — not accepting new frames",
    });
  });

  test("a condition that throws fails the call as any verb's throw does, and leaves nothing in flight", async () => {
    const { world } = waitingWorld();
    await expect(world.run("waitBroken", { seat: "builder-a" })).rejects.toThrow(
      "the probe's condition broke",
    );
    await world.dispatcher.inFlightSettled();
  });
});
