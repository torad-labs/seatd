import { describe, expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { groupNamed, seatNamed } from "#kernel/_seat-names.ts";
import type { Principal } from "#kernel/principal.ts";
import {
  errorOf,
  eventsRead,
  okResult,
  onlyResponse,
  type Peer,
  settled,
  untilUnread,
} from "./_connection-peer.ts";
import {
  attachTokenFor,
  hostPeer,
  liveSeat,
  printed,
  startedWorld,
  tokenPeer,
  type World,
} from "./_connection-world.ts";

/*
 * `subscribeEvents` with a filter, through the real server and feature services: `kinds` and `requester` only leave
 * out part of what the scope would carry, a subscriber that names no filter hears exactly what it did before, and the
 * caller's grant decides as it always did.
 */

const LEAD: Principal = { kind: "seat", seat: seatNamed("lead") };

async function subscribed(world: World, args: JsonObject): Promise<{ peer: Peer; ack: unknown }> {
  const peer = await hostPeer(world);
  peer.verb("subscribeEvents", args);
  await untilUnread(peer, 1);
  return { peer, ack: okResult(onlyResponse(peer.messages())) };
}

function seatsHeard(peer: Peer): string[] {
  return eventsRead(peer).map((event) => `${event.kind}:${event.seat}`);
}

describe("subscribeEvents kinds", () => {
  test("only the narrow kinds filter omits output from the same lifecycle", async () => {
    const world = await startedWorld();
    const narrow = await subscribed(world, { scope: "all", kinds: ["spawned", "exit"] });
    expect(narrow.ack).toEqual({ subscribed: true, scope: "all", kinds: ["spawned", "exit"] });

    const plain = await subscribed(world, { scope: "all" });
    const every = await subscribed(world, { scope: "all", kinds: ["spawned", "activity", "exit", "output"] });
    expect(plain.ack).toEqual({ subscribed: true, scope: "all" });

    const { process } = await liveSeat(world, "worker-1", { group: groupNamed("workers"), requester: LEAD });
    await printed(process, "hello");
    process.exit({ code: 0, signal: undefined });
    await settled();

    expect(seatsHeard(narrow.peer)).toEqual(["spawned:worker-1", "exit:worker-1"]);
    const heard = eventsRead(plain.peer);
    expect(heard.map((event) => event.kind)).toEqual(["spawned", "output", "exit"]);
    // The requester a filter matches never reaches the wire: the frames keep their keys.
    expect(heard.some((event) => "requester" in event)).toBe(false);
    expect(eventsRead(every.peer)).toEqual(heard);
    await world.server.close();
  });
});

describe("subscribeEvents requester", () => {
  test("keeps only the seats the named principal launched, inside the scope it already had", async () => {
    const world = await startedWorld();
    const all = await subscribed(world, { scope: "all", requester: "seat:lead" });
    const workers = await subscribed(world, { scope: "group", group: "workers", requester: "seat:lead" });
    // The lead launched nothing in this group, so this subscriber learns nothing of the lead's other seats.
    const elsewhere = await subscribed(world, { scope: "group", group: "idle", requester: "seat:lead" });
    expect(workers.ack).toEqual({
      subscribed: true,
      scope: "group",
      group: "workers",
      requester: "seat:lead",
    });

    const { process: fromLead } = await liveSeat(world, "lead-worker", {
      group: groupNamed("workers"),
      requester: LEAD,
    });
    const { process: fromHost } = await liveSeat(world, "host-worker", { group: groupNamed("workers") });
    const { process: leadElsewhere } = await liveSeat(world, "lead-other", {
      group: groupNamed("other"),
      requester: LEAD,
    });
    for (const process of [fromLead, fromHost, leadElsewhere]) {
      process.exit({ code: 0, signal: undefined });
    }
    await settled();

    expect(seatsHeard(all.peer)).toEqual([
      "spawned:lead-worker",
      "spawned:lead-other",
      "exit:lead-worker",
      "exit:lead-other",
    ]);
    expect(seatsHeard(workers.peer)).toEqual(["spawned:lead-worker", "exit:lead-worker"]);
    expect(seatsHeard(elsewhere.peer)).toEqual([]);
    await world.server.close();
  });
});

test("subscribeEvents rejects malformed filters, but an attach grant never even reaches parsing", async () => {
  const world = await startedWorld();
  const { seat } = await liveSeat(world, "worker-1");
  const attached = await tokenPeer(world, attachTokenFor(world, seat));
  const host = await hostPeer(world);
  const malformed: JsonObject[] = [
    { scope: "all", kinds: [] },
    { scope: "all", kinds: ["screen"] },
    { scope: "all", kinds: ["exit", "exit"] },
    { scope: "all", requester: "" },
  ];
  const valid: JsonObject[] = [
    { scope: "all" },
    { scope: "group", group: "workers" },
    { scope: "all", kinds: ["exit"], requester: "seat:worker-1" },
  ];
  for (const [caller, filters, error] of [
    [host, malformed, "MALFORMED"],
    [attached, [...valid, ...malformed], "PRINCIPAL_DENIED"],
  ] as const) {
    for (const args of filters) {
      caller.verb("subscribeEvents", args);
      await untilUnread(caller, 1);
      expect(errorOf(onlyResponse(caller.messages())).error, JSON.stringify(args)).toBe(error);
      expect(world.features.events.scopedObserverCount()).toBe(0);
    }
  }
  await world.server.close();
});
