import { describe, expect, test } from "bun:test";
import { okResult, onlyResponse, type Peer, settled, untilUnread } from "./_connection-peer.ts";
import {
  endedEpisodes,
  hostPeer,
  liveSeat,
  openEpisodeOf,
  refusalOf,
  seatNamed,
  startedWorld,
  tokenPeer,
} from "./_connection-world.ts";

const seat = seatNamed("agent-1");

/** Spawns the seat over the peer's connection, and says whether the daemon accepted it. */
async function spawnWasAccepted(peer: Peer): Promise<boolean> {
  peer.verb("spawn", { seat, provider: "claude" });
  await untilUnread(peer, 1);
  return onlyResponse(peer.messages()).ok;
}

describe("a kill", () => {
  test("destroys the victim's other connection through the kill's own revocation", async () => {
    const world = await startedWorld();
    const { seat: victim, token } = await liveSeat(world, "agent-1");
    const doomed = await tokenPeer(world, token);
    // The seat service closes the credentials inside its kill, and the server learns of it only
    // through the revocation delivery, never through a second read of its own.
    const killer = await hostPeer(world);
    killer.verb("kill", { seat: victim });
    await untilUnread(killer, 1);
    expect(okResult(onlyResponse(killer.messages())).killed).toBe(true);
    expect(doomed.connection.transport.isDestroyed).toBe(true);
    // The grant went with the kill: the seat's token authenticates nobody after it.
    expect(await refusalOf(world, token)).toBe("PRINCIPAL_DENIED");
    await world.server.close();
  });

  test("a revocation outside any kill destroys the bound connection", async () => {
    const world = await startedWorld();
    const { process, token } = await liveSeat(world, "agent-1");
    const doomed = await tokenPeer(world, token);
    // A natural exit invalidates the seat's grant without any kill verb running.
    process.exit({ code: 0, signal: undefined });
    await settled();
    expect(doomed.connection.transport.isDestroyed).toBe(true);
    expect(await refusalOf(world, token)).toBe("PRINCIPAL_DENIED");
    await world.server.close();
  });
});

describe("lost-connection episode ownership", () => {
  test("closing the connection stamps the generation it spawned", async () => {
    const world = await startedWorld();
    const peer = await hostPeer(world);
    expect(await spawnWasAccepted(peer)).toBe(true);
    const episode = openEpisodeOf(world, seat);
    expect(world.features.endOf(episode)).toBeUndefined();
    peer.connection.hooks.closed();
    await settled();
    expect(world.features.endOf(episode)).toBe("faultTruncated");
    await world.server.close();
  });

  test("a spawn that completes after its connection closed is stamped on completion", async () => {
    const world = await startedWorld();
    const release = world.features.scopes.holdSurvivorScans();
    const peer = await hostPeer(world);
    peer.verb("spawn", { seat, provider: "claude" });
    await settled();
    peer.connection.hooks.closed();
    await settled();
    // The release ran before the spawn existed, so there was nothing to stamp yet.
    expect(openEpisodeOf(world, seat)).toBeUndefined();
    expect(endedEpisodes(world, seat)).toEqual([]);
    release();
    await settled();
    // The seat came up, and the episode it opened was stamped the moment the spawn completed.
    expect(world.features.seats.isAlive(seat)).toBe(true);
    expect(openEpisodeOf(world, seat)).toBeUndefined();
    const ended = endedEpisodes(world, seat);
    expect(ended).toHaveLength(1);
    expect(world.features.endOf(ended[0])).toBe("faultTruncated");
    await world.server.close();
  });
});

describe("lost-connection episode ownership against a kill and a reused name", () => {
  test("a kill that stamped first wins over the later connection loss", async () => {
    const world = await startedWorld();
    const peer = await hostPeer(world);
    expect(await spawnWasAccepted(peer)).toBe(true);
    const episode = openEpisodeOf(world, seat);
    // The kill's stamp lands first; the connection's later loss must not overwrite it.
    const killer = await hostPeer(world);
    killer.verb("kill", { seat });
    await untilUnread(killer, 1);
    expect(okResult(onlyResponse(killer.messages())).killed).toBe(true);
    expect(world.features.endOf(episode)).toBe("killed");
    peer.connection.hooks.closed();
    await settled();
    expect(world.features.endOf(episode)).toBe("killed");
    await world.server.close();
  });

  test("two generations reusing one seat name are stamped by identity, never merged", async () => {
    const world = await startedWorld();
    const peer = await hostPeer(world);
    expect(await spawnWasAccepted(peer)).toBe(true);
    const first = openEpisodeOf(world, seat);
    world.features.processOf(seat).exit({ code: 0, signal: undefined });
    await settled();
    expect(await spawnWasAccepted(peer)).toBe(true);
    const second = openEpisodeOf(world, seat);
    expect(second).not.toBe(first);
    peer.connection.hooks.closed();
    await settled();
    expect(world.features.endOf(first)).toBe("natural");
    expect(world.features.endOf(second)).toBe("faultTruncated");
    await world.server.close();
  });
});
