import { describe, expect, test } from "bun:test";
import { seatNamed } from "#kernel/_seat-names.ts";
import { errorOf, objectOf, okResult, onlyResponse, settled, untilUnread } from "./_connection-peer.ts";
import { attachTokenFor } from "./_connection-world.ts";
import { arrayOf, connected, hostPeer, startedWorld, stringOf } from "./_daemon-server-world.ts";

describe("verbs over the socket: list", () => {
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
  test("a spawned seat authenticates as itself until the host kills it", async () => {
    const world = await startedWorld();
    const peer = await hostPeer(world);
    peer.messages();
    peer.verb("spawn", { seat: "agent-1", provider: "claude" });
    await untilUnread(peer, 1);
    const result = okResult(onlyResponse(peer.messages()));
    expect(result.seat).toBe("agent-1");
    const [process] = world.features.launcher.processes;
    expect(result.pid).toBe(process?.pid);
    // The token the reply carries is the one the seat's own process was started with, and it
    // speaks for that seat.
    expect(process?.spec.env.TORAD_SEAT_TOKEN).toBe(stringOf(result.token));
    const asSeat = await connected(world, stringOf(result.token));
    asSeat.messages();
    asSeat.verb("whoami");
    await untilUnread(asSeat, 1);
    expect(okResult(onlyResponse(asSeat.messages()))).toEqual({ seat: "agent-1" });
    peer.verb("identify", { token: stringOf(result.token) });
    await untilUnread(peer, 1);
    expect(okResult(onlyResponse(peer.messages()))).toEqual({ seat: "agent-1" });

    peer.verb("kill", { seat: "agent-1" });
    await untilUnread(peer, 1);
    expect(okResult(onlyResponse(peer.messages())).killed).toBe(true);
    expect(world.features.seats.isAlive(seatNamed("agent-1"))).toBe(false);
    expect(process?.hasExited).toBe(true);
    expect(asSeat.connection.transport.isDestroyed).toBe(true);
    peer.verb("kill", { seat: "ghost-9" });
    await untilUnread(peer, 1);
    expect(okResult(onlyResponse(peer.messages())).killed).toBe(false);
    await world.server.close();
  });
});

describe("verbs over the socket: seat and attach tokens", () => {
  test("only the seat token can list and stop peers; a refused attach client can still read its own seat", async () => {
    const world = await startedWorld();
    const { spawned } = await world.features.spawnSeat("agent-1");
    const other = await world.features.spawnSeat("agent-2");
    const peer = await connected(world, spawned.token);
    const attached = await connected(world, attachTokenFor(world, spawned.seat));
    peer.messages();
    attached.messages();
    attached.verb("list");
    peer.verb("list");
    await untilUnread(attached, 1);
    expect(errorOf(onlyResponse(attached.messages())).error).toBe("PRINCIPAL_DENIED");
    await untilUnread(peer, 1);
    const listed = arrayOf(okResult(onlyResponse(peer.messages())).seats ?? null);
    expect(listed.map((row) => stringOf(objectOf(row).seat)).sort()).toEqual(["agent-1", "agent-2"]);
    expect(listed).toContainEqual(expect.objectContaining({ seat: "agent-1", pid: spawned.pid }));
    peer.verb("kill", { seat: "agent-2" });
    await untilUnread(peer, 1);
    expect(okResult(onlyResponse(peer.messages())).killed).toBe(true);
    await settled();
    expect(world.features.seats.isAlive(other.spawned.seat)).toBe(false);

    attached.verb("readScreen", { seat: "agent-1" });
    await untilUnread(attached, 1);
    expect(onlyResponse(attached.messages()).ok).toBe(true);
    await world.server.close();
  });
});

describe("verbs over the socket: draining", () => {
  test("closing admission blocks only spawns, then refusing verbs leaves only quiesce available", async () => {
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

    world.server.refuseVerbs();
    peer.verb("whoami");
    await untilUnread(peer, 1);
    expect(errorOf(onlyResponse(peer.messages())).error).toBe("BACKEND_DENIED");
    peer.verb("quiesce");
    await untilUnread(peer, 1);
    expect(okResult(onlyResponse(peer.messages()))).toEqual({ quiesced: true });
    expect(world.features.daemon.state().kind).toBe("quiesced");
    peer.verb("quiesce");
    await untilUnread(peer, 1);
    expect(onlyResponse(peer.messages())).toEqual({
      ok: false,
      error: "BACKEND_DENIED",
      reason: "daemon is quiesced: quiesce refused",
    });
    await world.server.close();
  });
});
