import { expect, test } from "bun:test";
import { joinedOutput, untilUnread } from "./_connection-peer.ts";
import { hostPeer, liveSeat, printed, startedWorld, viewportPeer } from "./_connection-world.ts";

const QUERY = "\u001b[6n";

test("a raw terminal gets its query without a duplicate daemon reply, and disconnect hands replies back", async () => {
  const world = await startedWorld();
  const { seat, process } = await liveSeat(world, "raw-query");
  const peer = await hostPeer(world);
  const watcher = await hostPeer(world);
  try {
    await viewportPeer(world, seat);
    watcher.verb("watch", { seat, terminalReplies: true });
    await untilUnread(watcher, 1);
    await printed(process, QUERY);
    expect(process.replies).toHaveLength(1);

    peer.verb("attach", { seat, terminalReplies: true });
    await untilUnread(peer, 1);
    peer.messages();
    await printed(process, QUERY);
    expect(joinedOutput(peer.messages())).toContain(QUERY);
    expect(process.replies).toHaveLength(1);

    peer.connection.hooks.closed();
    await printed(process, QUERY);
    expect(process.replies).toHaveLength(2);
  } finally {
    await world.server.close();
  }
});
