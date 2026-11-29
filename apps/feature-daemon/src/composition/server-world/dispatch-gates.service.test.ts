import { describe, expect, test } from "bun:test";
import { ERROR_CODES } from "@seatd/protocol/error-codes";
import type { WireFailure } from "@seatd/protocol/protocol-result";
import { VERB_TABLE } from "@seatd/protocol/verbs";
import { createDaemonServerMemory } from "#features/daemon/daemon-server.memory.ts";
import {
  asBuilder,
  attached,
  builder,
  compareText,
  DECLARE_ARGS,
  FLEET_CALLS,
  fleetTour,
  gym,
  harness,
  host,
  orchestrator,
  outbox,
  refusalOf,
  replyOf,
} from "./_dispatch-world.ts";

const LAUNCHING_VERBS: readonly string[] = ["start", "resume", "restart", "recover"];
const LAUNCH_CALLS = FLEET_CALLS.filter((call) => LAUNCHING_VERBS.includes(call.verb));

describe("who is refused the fleet verbs", () => {
  test("an attach principal is refused every lifecycle and messaging verb, and nothing runs", async () => {
    const world = harness();
    await world.features.spawnSeat("builder-a");
    const outcomes = await Promise.all(
      FLEET_CALLS.map((call) => world.as(attached).run(call.verb, call.args)),
    );
    for (const outcome of outcomes) {
      expect(refusalOf(outcome).code).toBe("PRINCIPAL_DENIED");
    }
    expect(world.features.declarations.listDeclarations()).toEqual([]);
    expect(world.features.seats.isAlive(builder)).toBe(true);
    expect(world.features.launcher.processes).toHaveLength(1);
    expect(outbox(world)).toEqual([]);
  });

  test("a seat may ask for any seat's status, and stop another seat", async () => {
    const world = harness();
    await world.features.spawnSeat("builder-a");
    await world.features.spawnSeat("reviewer-b");
    expect(replyOf(await world.as(asBuilder).run("status", { seat: "builder-a" })).seat).toBe("builder-a");
    expect(replyOf(await world.as(asBuilder).run("status", { seat: "reviewer-b" })).seat).toBe("reviewer-b");
    expect(replyOf(await world.as(asBuilder).run("stop", { seat: "reviewer-b" })).killed).toBe(true);
  });
});

describe("who may call every fleet verb", () => {
  test("host, gym, orchestrator and a seat may call every one of them, and each one does its work", async () => {
    const tours = await Promise.all(
      [host, gym, orchestrator, asBuilder].map(async (principal) => {
        const world = harness();
        const tour = await fleetTour((verb, args) =>
          world.features.drive(world.as(principal).run(verb, args)),
        );
        return { world, tour };
      }),
    );
    for (const { world, tour } of tours) {
      for (const { verb, outcome } of tour) {
        expect({ verb, kind: outcome.kind }).toEqual({ verb, kind: "reply" });
      }
      expect(world.features.declarations.listDeclarations()).toEqual([]);
    }
  });
});

describe("the quiesce and refused-verb gates", () => {
  test("while quiesced every fleet verb is BACKEND_DENIED and nothing runs", async () => {
    const world = harness();
    await world.features.runDaemon(createDaemonServerMemory());
    await world.features.spawnSeat("builder-a");
    expect((await world.features.drive(world.features.daemon.quiesce())).ok).toBe(true);
    const outcomes = await Promise.all(FLEET_CALLS.map((call) => world.run(call.verb, call.args)));
    for (const outcome of outcomes) {
      const refusal = refusalOf(outcome);
      expect(refusal.code).toBe("BACKEND_DENIED");
      expect(refusal.reason).toBe("server is quiesced — not accepting new frames");
    }
    expect(world.features.declarations.listDeclarations()).toEqual([]);
    expect(world.features.seats.isAlive(builder)).toBe(true);
    expect(outbox(world)).toEqual([]);
  });

  test("once verbs are refused every fleet verb is BACKEND_DENIED too", async () => {
    const world = harness();
    world.dispatcher.refuseVerbs();
    const outcomes = await Promise.all(FLEET_CALLS.map((call) => world.run(call.verb, call.args)));
    for (const outcome of outcomes) {
      expect(refusalOf(outcome).code).toBe("BACKEND_DENIED");
    }
    expect(world.features.declarations.listDeclarations()).toEqual([]);
    expect(world.features.launcher.processes).toEqual([]);
    expect(outbox(world)).toEqual([]);
    await world.dispatcher.inFlightSettled();
  });
});

describe("the admission gate", () => {
  test("once admission closes no verb that launches a seat runs, and the rest keep answering", async () => {
    const world = harness();
    await world.features.spawnSeat("builder-a");
    world.dispatcher.closeAdmission();
    const outcomes = await Promise.all(LAUNCH_CALLS.map((call) => world.run(call.verb, call.args)));
    for (const outcome of outcomes) {
      expect(refusalOf(outcome)).toEqual({ code: "BACKEND_DENIED", reason: "spawn admission is closed" });
    }
    expect(world.features.launcher.processes).toHaveLength(1);
    expect(replyOf(await world.run("declare", DECLARE_ARGS)).updated).toBe(false);
    expect(replyOf(await world.run("sendMessage", { seat: "builder-a", text: "still open" })).state).toBe(
      "queued",
    );
    expect(replyOf(await world.run("status", { seat: "builder-a" })).seat).toBe("builder-a");
    expect(replyOf(await world.run("stop", { seat: "builder-a" })).killed).toBe(true);
  });
});

describe("the wire the client reads", () => {
  test("every reply of every fleet verb reads back through the protocol's own result reader", async () => {
    const world = harness();
    const tour = await fleetTour((verb, args) => world.features.drive(world.run(verb, args)));
    const toured: readonly string[] = tour.map((step) => step.verb);
    expect([...toured].sort(compareText)).toEqual(FLEET_CALLS.map((call) => call.verb).sort(compareText));
    for (const { verb, outcome } of tour) {
      const read = VERB_TABLE[verb].readResult(replyOf(outcome));
      expect({ verb, isRead: read.ok }).toEqual({ verb, isRead: true });
    }
  });

  test("a refusal of any fleet verb uses one of the five codes the protocol allows", async () => {
    const world = harness();
    const refusals: WireFailure[] = [];
    for (const principal of [asBuilder, attached, host]) {
      for (const call of FLEET_CALLS) {
        const outcome = await world.as(principal).run(call.verb, call.args);
        if (outcome.kind === "refused") {
          refusals.push(outcome.failure);
        }
      }
    }
    expect(refusals.length).toBeGreaterThan(0);
    for (const refusal of refusals) {
      expect(ERROR_CODES).toContain(refusal.code);
    }
  });
});
