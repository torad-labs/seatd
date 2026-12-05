import { expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { readListResult } from "@seatd/protocol/verb-results-roster";
import type { VerbName } from "@seatd/protocol/verb-set.types";
import { okResult, onlyResponse, type Peer, untilUnread } from "./_connection-peer.ts";
import { liveSeat, seatNamed, startedWorld, tokenPeer } from "./_connection-world.ts";
import { attached, harness, refusalOf } from "./_dispatch-world.ts";

const SIGKILL_NUMBER = 9;

async function reply(peer: Peer, verb: VerbName, args?: JsonObject): Promise<JsonObject> {
  peer.verb(verb, args);
  await untilUnread(peer, 1);
  return okResult(onlyResponse(peer.messages()));
}

test("a parent stops its disposable child by the listed episode after rename, never its replacement", async () => {
  const world = await startedWorld();
  try {
    const parent = await liveSeat(world, "parent");
    const peer = await tokenPeer(world, parent.token);
    const spawn = { seat: "worker", provider: "claude", episodeLabel: "reused" };
    await reply(peer, "spawn", spawn);
    const child = world.features.processOf(seatNamed("worker"));
    const roster = readListResult(await reply(peer, "list"));
    if (!roster.ok) {
      throw new Error(roster.error.reason);
    }
    const episodeId = roster.value.seats.find((row) => row.requester === "seat:parent")?.id;
    if (episodeId === undefined) {
      throw new Error("the child's roster entry did not identify its episode");
    }
    expect(world.features.seats.rename(seatNamed("worker"), seatNamed("renamed")).ok).toBe(true);
    expect(await reply(peer, "killEpisode", { episodeId })).toEqual({
      killed: true,
      observedExit: { signal: SIGKILL_NUMBER },
    });
    expect(child.hasExited).toBe(true);
    await reply(peer, "spawn", spawn);
    expect(await reply(peer, "killEpisode", { episodeId })).toEqual({ killed: false });
    expect(world.features.processOf(seatNamed("worker")).hasExited).toBe(false);
    expect(parent.process.hasExited).toBe(false);
  } finally {
    await world.server.close();
  }
});

test("attach cannot stop an episode; missing and malformed IDs never mean kill by name", async () => {
  const world = harness();
  const child = await world.features.spawnSeat("builder-a");
  const episodeId = `seat_${child.spawned.episode}`;
  expect(refusalOf(await world.as(attached).run("killEpisode", { episodeId })).code).toBe("PRINCIPAL_DENIED");
  for (const invalid of [null, "", "builder-a", "seat_01", "seat_0", "seat_9007199254740992"]) {
    expect(refusalOf(await world.run("killEpisode", { seat: "builder-a", episodeId: invalid })).code).toBe(
      "MALFORMED",
    );
  }
  expect(refusalOf(await world.run("killEpisode", { seat: "builder-a" })).code).toBe("MALFORMED");
  expect(child.process.hasExited).toBe(false);
});
