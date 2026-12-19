import { describe, expect, test } from "bun:test";
import { attachTokenFor } from "./_connection-world.ts";
import {
  arrayOf,
  connected,
  errorOf,
  hostPeer,
  objectOf,
  okResult,
  onlyResponse,
  settled,
  startedWorld,
  stringOf,
  untilUnread,
} from "./_daemon-server-world.ts";

describe("verbs over the socket: who and what is listed", () => {
  test("whoami answers the caller's own seat", async () => {
    const world = await startedWorld();
    const { spawned } = await world.features.spawnSeat("agent-1");
    const peer = await connected(world, spawned.token);
    peer.messages();
    peer.verb("whoami");
    await untilUnread(peer, 1);
    expect(okResult(onlyResponse(peer.messages())).seat).toBe("agent-1");
    await world.server.close();
  });

  test("list answers the seats the daemon holds", async () => {
    const world = await startedWorld();
    const { spawned } = await world.features.spawnSeat("agent-1");
    const peer = await hostPeer(world);
    peer.messages();
    peer.verb("list");
    await untilUnread(peer, 1);
    const rows = arrayOf(okResult(onlyResponse(peer.messages())).seats ?? []);
    expect(rows.length).toBe(1);
    const [first] = rows;
    const row = objectOf(first ?? null);
    expect(row.seat).toBe("agent-1");
    expect(row.pid).toBe(spawned.pid);
    await world.server.close();
  });

  test("list reports a crashed seat with the number of the signal it died from", async () => {
    const world = await startedWorld();
    const { spawned, process } = await world.features.spawnSeat("agent-1");
    process.exit({ code: undefined, signal: "SIGABRT" });
    await settled();
    const peer = await hostPeer(world);
    peer.messages();
    peer.verb("list");
    await untilUnread(peer, 1);
    const rows = arrayOf(okResult(onlyResponse(peer.messages())).seats ?? []);
    // This world observes no activity, so the row's activity is unknown, as its status reports none.
    expect(rows).toEqual([
      {
        seat: "agent-1",
        pid: spawned.pid,
        exited: true,
        signal: 6,
        workDir: "/srv/seatd",
        activity: "unknown",
        requester: "host",
        id: `seat_${spawned.episode}`,
        kind: "interactive",
        ephemeral: false,
        tags: {},
      },
    ]);
    await world.server.close();
  });
});

describe("verbs over the socket: spawn and kill", () => {
  test("spawn starts a seat and answers the token it runs under", async () => {
    const world = await startedWorld();
    const peer = await hostPeer(world);
    peer.messages();
    peer.verb("spawn", { seat: "agent-1", provider: "claude" });
    await untilUnread(peer, 1);
    const result = okResult(onlyResponse(peer.messages()));
    expect(result.seat).toBe("agent-1");
    expect(result.pid).toBe(world.features.launcher.processes[0]?.pid);
    // The token the reply carries is the one the seat's own process was started with, and it
    // speaks for that seat.
    expect(world.features.launcher.processes[0]?.spec.env.TORAD_SEAT_TOKEN).toBe(stringOf(result.token));
    const asSeat = await connected(world, stringOf(result.token));
    asSeat.messages();
    asSeat.verb("whoami");
    await untilUnread(asSeat, 1);
    expect(okResult(onlyResponse(asSeat.messages())).seat).toBe("agent-1");
    await world.server.close();
  });

  test("kill answers whether the seat died", async () => {
    const world = await startedWorld();
    const { spawned, process } = await world.features.spawnSeat("agent-1");
    const peer = await hostPeer(world);
    peer.messages();
    peer.verb("kill", { seat: "agent-1" });
    await untilUnread(peer, 1);
    expect(okResult(onlyResponse(peer.messages())).killed).toBe(true);
    expect(world.features.seats.isAlive(spawned.seat)).toBe(false);
    expect(process.hasExited).toBe(true);
    peer.verb("kill", { seat: "ghost-9" });
    await untilUnread(peer, 1);
    expect(okResult(onlyResponse(peer.messages())).killed).toBe(false);
    await world.server.close();
  });
});

describe("verbs over the socket: a seat's token", () => {
  test("is allowed what the host's is: it lists every seat and stops another", async () => {
    const world = await startedWorld();
    const { spawned } = await world.features.spawnSeat("agent-1");
    const other = await world.features.spawnSeat("agent-2");
    const peer = await connected(world, spawned.token);
    peer.messages();
    peer.verb("list");
    await untilUnread(peer, 1);
    const listed = arrayOf(okResult(onlyResponse(peer.messages())).seats ?? null);
    expect(listed.map((row) => stringOf(objectOf(row).seat)).sort()).toEqual(["agent-1", "agent-2"]);
    peer.verb("kill", { seat: "agent-2" });
    await untilUnread(peer, 1);
    expect(okResult(onlyResponse(peer.messages())).killed).toBe(true);
    await settled();
    expect(world.features.seats.isAlive(other.spawned.seat)).toBe(false);
    await world.server.close();
  });
});

describe("verbs over the socket: refusals", () => {
  test("an unregistered verb is refused and the connection survives", async () => {
    const world = await startedWorld();
    const peer = await hostPeer(world);
    peer.messages();
    peer.send({ verb: "frobnicate" });
    await untilUnread(peer, 1);
    expect(errorOf(onlyResponse(peer.messages())).error).toBe("MALFORMED");
    peer.verb("whoami");
    await untilUnread(peer, 1);
    expect(okResult(onlyResponse(peer.messages())).seat).toBe("host");
    await world.server.close();
  });

  test("a verb the caller is not allowed answers PRINCIPAL_DENIED and the connection survives", async () => {
    const world = await startedWorld();
    const { spawned } = await world.features.spawnSeat("agent-1");
    const peer = await connected(world, attachTokenFor(world, spawned.seat));
    peer.messages();
    // `list` is outside an attach token's verbs.
    peer.verb("list");
    await untilUnread(peer, 1);
    expect(errorOf(onlyResponse(peer.messages())).error).toBe("PRINCIPAL_DENIED");
    peer.verb("readScreen", { seat: "agent-1" });
    await untilUnread(peer, 1);
    expect(onlyResponse(peer.messages()).ok).toBe(true);
    await world.server.close();
  });

  test("inFlightSettled resolves once no verb is running", async () => {
    const world = await startedWorld();
    const peer = await hostPeer(world);
    peer.messages();
    peer.verb("whoami");
    await untilUnread(peer, 1);
    peer.messages();
    await expect(world.server.inFlightSettled()).resolves.toBeUndefined();
    await world.server.close();
  });
});

describe("verbs over the socket: draining", () => {
  test("refuseVerbs closes every verb but quiesce, and the quiesce reaches the daemon", async () => {
    const world = await startedWorld();
    const peer = await hostPeer(world);
    peer.messages();
    world.server.refuseVerbs();
    peer.verb("whoami");
    await untilUnread(peer, 1);
    expect(errorOf(onlyResponse(peer.messages())).error).toBe("BACKEND_DENIED");
    peer.verb("quiesce");
    await untilUnread(peer, 1);
    expect(okResult(onlyResponse(peer.messages())).quiesced).toBe(true);
    expect(world.features.daemon.state().kind).toBe("quiesced");
    await world.server.close();
  });

  test("closeAdmission refuses spawns while other verbs keep answering", async () => {
    const world = await startedWorld();
    const peer = await hostPeer(world);
    peer.messages();
    world.server.closeAdmission();
    peer.verb("spawn", { seat: "agent-1", provider: "claude" });
    await untilUnread(peer, 1);
    expect(errorOf(onlyResponse(peer.messages())).error).toBe("BACKEND_DENIED");
    expect(world.features.launcher.processes).toEqual([]);
    peer.verb("whoami");
    await untilUnread(peer, 1);
    expect(okResult(onlyResponse(peer.messages())).seat).toBe("host");
    await world.server.close();
  });
});
