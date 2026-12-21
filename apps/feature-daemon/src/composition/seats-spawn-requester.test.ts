import { describe, expect, test } from "bun:test";
import type { PipeSpawnArguments } from "@seatd/protocol/verb-pipe-seat";
import type { ScopedSeatEvent } from "#features/events/event.types.ts";
import { createFirstLaunchBypass } from "#features/seats/first-launch-bypass.service.ts";
import { pipeVerbs } from "#features/seats/seat-pipe-verbs.handler.ts";
import { CALLER_PID, SEAT, scopeNamed } from "./_pipe-seat-world.ts";
import { createSeatWorld, type SeatWorld, seatNamed, spawnRequest } from "./_seat-world.ts";

/*
 * Who launched a seat, as its scoped events carry it for a subscriber that filters by requester: the principal that
 * asked for the launch, and nobody for a running program its caller registers again after a restart of seatd, since
 * that caller did not launch it and who did is not kept. The seat and events services are the real ones.
 */

const KEPT_CONNECTION: AbortSignal = new AbortController().signal;
const KEPT_TOKEN = "7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a";
const SURVIVING_SCOPE = scopeNamed("seatd-spawn-desk-1-0abc.scope");

function heardSpawns(world: SeatWorld): ScopedSeatEvent[] {
  const heard: ScopedSeatEvent[] = [];
  world.events.subscribeScoped({
    kinds: new Set(["spawned"] as const),
    deliver(event: ScopedSeatEvent): "queued" {
      heard.push(event);
      return "queued";
    },
  });
  return heard;
}

describe("the requester a seat's scoped events carry", () => {
  test("is the principal that asked for the launch", async () => {
    const world = createSeatWorld({ isCapping: true });
    const heard = heardSpawns(world);
    const spawned = await world.seats.spawn(
      spawnRequest("worker-1", { requester: { kind: "seat", seat: seatNamed("lead") } }),
    );
    expect(spawned.ok).toBe(true);
    expect(heard.map((event) => [event.seat, event.requester])).toEqual([["worker-1", "seat:lead"]]);
  });

  test("is unknown, not the registering caller, for a running program registered again after a restart", async () => {
    const world = createSeatWorld({ isCapping: true });
    world.scopes.seedSurvivor(SURVIVING_SCOPE);
    const heard = heardSpawns(world);
    const adopt: NonNullable<PipeSpawnArguments["adopt"]> = {
      pid: CALLER_PID,
      scope: SURVIVING_SCOPE,
      token: KEPT_TOKEN,
    };
    const verb = pipeVerbs({
      seats: world.seats,
      firstLaunchBypass: createFirstLaunchBypass({ clock: world.clock, logger: world.logger }),
    }).pipeSpawn;
    const answer = await verb.run({
      connectionLost: KEPT_CONNECTION,
      principal: { kind: "host" },
      args: {
        provider: "/usr/bin/claude",
        workDir: "/home/op/project",
        seat: SEAT,
        extraArgs: [],
        adopt,
        hostSession: undefined,
      },
    });
    expect(answer.kind).toBe("reply");
    expect(heard.map((event) => [event.seat, event.requester])).toEqual([[SEAT, null]]);
  });
});
