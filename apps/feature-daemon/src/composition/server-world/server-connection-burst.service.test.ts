import { expect, test } from "bun:test";
import { MAX_FRAMES_PER_CHUNK, MAX_QUEUED_VERB_FRAMES } from "@seatd/protocol/limits";
import { ANSWERS_AS_HOST, probeConnection } from "./_connection-peer.ts";
import { hostPeer, startedWorld } from "./_connection-world.ts";

test("a burst over the verb queue limit gets ordered refusals without losing the connection", async () => {
  const world = await startedWorld();
  const peer = await hostPeer(world);
  const accepted = MAX_QUEUED_VERB_FRAMES + 1;
  const overflow = 4;
  try {
    for (let index = 0; index < accepted + overflow; index += 1) {
      peer.verb("whoami");
    }
    await Bun.sleep(0);
    const replies = peer
      .messages()
      .filter((message) => message.kind === "response")
      .map((message) => message.response);
    expect(replies).toHaveLength(accepted + overflow);
    expect(replies.slice(0, accepted).every((reply) => reply.ok)).toBe(true);
    expect(replies.slice(accepted)).toEqual(
      Array.from({ length: overflow }, () => ({
        ok: false,
        error: "SPAWN_FAILED",
        reason: "verb queue full; retry after outstanding replies",
      })),
    );
    expect(await probeConnection(peer)).toEqual(ANSWERS_AS_HOST);
  } finally {
    await world.server.close();
  }
});

test("sustained excess requests remain bounded to the overloaded connection", async () => {
  const world = await startedWorld();
  const peer = await hostPeer(world);
  const other = await hostPeer(world);
  try {
    const overLimit = MAX_QUEUED_VERB_FRAMES + MAX_FRAMES_PER_CHUNK + 2;
    for (let index = 0; index < overLimit; index += 1) {
      peer.verb("whoami");
    }
    expect(peer.connection.transport.isDestroyed).toBe(true);
    expect(await probeConnection(other)).toEqual(ANSWERS_AS_HOST);
  } finally {
    await world.server.close();
  }
});
