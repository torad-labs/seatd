import { describe, expect, test } from "bun:test";
import { VERB_TABLE } from "@seatd/protocol/verbs";
import { createDaemonServerMemory } from "#features/daemon/daemon-server.memory.ts";
import {
  asBuilder,
  attached,
  builder,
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
  reviewer,
} from "./_dispatch-world.ts";

const LAUNCHING_VERBS: readonly string[] = ["start", "resume", "restart", "recover"];
const LAUNCH_CALLS = FLEET_CALLS.filter((call) => LAUNCHING_VERBS.includes(call.verb));

describe("who is refused the fleet verbs", () => {
  test("an attach principal is confined to interactive verbs on its own seat", async () => {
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

    // Even permitted interactive verbs are confined to this token's seat.
    await world.features.spawnSeat("reviewer-b");
    const caller = world.as(attached);
    for (const verb of ["submit", "attach_token_mint"]) {
      expect(refusalOf(await caller.run(verb, { seat: "builder-a" }))).toEqual({
        code: "PRINCIPAL_DENIED",
        reason: `attach: principal is seat-scoped interactive — ${verb} is outside its verb set`,
      });
    }
    expect(refusalOf(await caller.run("readScreen", { seat: "reviewer-b" }))).toEqual({
      code: "PRINCIPAL_DENIED",
      reason: "attach: principal may only address its own seat",
    });
  });

  test("a seat may ask for any seat's status, and stop another seat", async () => {
    const world = harness();
    await world.features.spawnSeat("builder-a");
    const spawned = await world.features.drive(
      world.as(asBuilder).run("spawn", { seat: "reviewer-b", provider: "claude" }),
    );
    expect(replyOf(spawned)).toMatchObject({ seat: "reviewer-b" });
    const process = world.features.processOf(reviewer);
    expect(replyOf(await world.as(asBuilder).run("status", { seat: "builder-a" })).seat).toBe("builder-a");
    expect(replyOf(await world.as(asBuilder).run("status", { seat: "reviewer-b" }))).toMatchObject({
      seat: "reviewer-b",
      launch: { requester: "seat:builder-a" },
    });
    expect(replyOf(await world.as(asBuilder).run("stop", { seat: "reviewer-b" }))).toEqual({ killed: true });
    expect(process.hasExited).toBe(true);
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
        const read = VERB_TABLE[verb].readResult(replyOf(outcome));
        expect(read.ok, verb).toBe(true);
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
