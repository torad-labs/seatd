import { expect, test } from "bun:test";
import { seatNamed } from "#kernel/_seat-names.ts";
import { okResult, onlyResponse, type Peer, settled, untilUnread } from "./_connection-peer.ts";
import {
  endedEpisodes,
  hostPeer,
  openEpisodeOf,
  refusalOf,
  startedWorld,
  tokenPeer,
} from "./_connection-world.ts";

const seat = seatNamed("agent-1");

/** The token the server returned to the owner of this generation. */
async function spawnToken(peer: Peer): Promise<string> {
  peer.verb("spawn", { seat, provider: "claude" });
  await untilUnread(peer, 1);
  const { token } = okResult(onlyResponse(peer.messages()));
  if (typeof token !== "string") {
    throw new Error("spawn returned no seat token");
  }
  return token;
}

test("a spawn that completes after its connection closed brings up a live seat, its episode open", async () => {
  const world = await startedWorld();
  const release = world.features.scopes.holdSurvivorScans();
  const peer = await hostPeer(world);
  peer.verb("spawn", { seat, provider: "claude" });
  await settled();
  peer.connection.hooks.closed();
  await settled();
  expect(openEpisodeOf(world, seat)).toBeUndefined();
  release();
  await settled();
  // The seat came up after its connection had gone, and is an ordinary live seat.
  expect(world.features.seats.isAlive(seat)).toBe(true);
  expect(openEpisodeOf(world, seat)).toBeDefined();
  expect(endedEpisodes(world, seat)).toEqual([]);
  await world.server.close();
});

test("a kill after its spawner's connection closed ends it, and its episode records the kill", async () => {
  const world = await startedWorld();
  const peer = await hostPeer(world);
  const token = await spawnToken(peer);
  const doomed = await tokenPeer(world, token);
  const episode = openEpisodeOf(world, seat);
  peer.connection.hooks.closed();
  await settled();
  expect(world.features.seats.isAlive(seat)).toBe(true);
  expect(openEpisodeOf(world, seat)).toBe(episode);
  expect(endedEpisodes(world, seat)).toEqual([]);
  expect(doomed.connection.transport.isDestroyed).toBe(false);
  const killer = await hostPeer(world);
  killer.verb("kill", { seat });
  await untilUnread(killer, 1);
  expect(okResult(onlyResponse(killer.messages())).killed).toBe(true);
  expect(doomed.connection.transport.isDestroyed).toBe(true);
  expect(await refusalOf(world, token)).toBe("PRINCIPAL_DENIED");
  expect(world.features.endOf(episode)).toBe("killed");
  peer.connection.hooks.closed();
  await settled();
  expect(world.features.endOf(episode)).toBe("killed");
  await world.server.close();
});

test("a natural exit revokes only its generation; a later connection loss leaves its successor running", async () => {
  const world = await startedWorld();
  const peer = await hostPeer(world);
  const token = await spawnToken(peer);
  const first = openEpisodeOf(world, seat);
  if (first === undefined) {
    throw new Error("spawned seat has no episode");
  }
  const process = world.features.processOf(seat);
  expect(token).not.toBe("");
  const doomed = await tokenPeer(world, token);
  process.exit({ code: 0, signal: undefined });
  await settled();
  expect(doomed.connection.transport.isDestroyed).toBe(true);
  expect(await refusalOf(world, token)).toBe("PRINCIPAL_DENIED");
  expect(await spawnToken(peer)).not.toBe(token);
  const second = openEpisodeOf(world, seat);
  expect(second).toBeDefined();
  expect(second).not.toBe(first);
  expect(world.features.endOf(second)).toBeUndefined();
  peer.connection.hooks.closed();
  await settled();
  expect(world.features.endOf(first)).toBe("natural");
  expect(world.features.seats.isAlive(seat)).toBe(true);
  expect(openEpisodeOf(world, seat)).toBe(second);
  expect(world.features.endOf(second)).toBeUndefined();
  expect(endedEpisodes(world, seat)).toEqual([first]);
  await world.server.close();
});
