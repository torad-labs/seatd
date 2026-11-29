import { expect, test } from "bun:test";
import { errorOf, okResult, onlyResponse, settled, untilUnread } from "./_connection-peer.ts";
import { hostPeer, liveSeat, startedWorld } from "./_connection-world.ts";

/*
 * When an attach token may be asked for. A seat's tokens are revoked as its kill begins, so a token minted after
 * that would never be revoked, and would open the next seat started under the same name.
 */

test("a running seat is given an attach token, and a seat being killed is not", async () => {
  // A capped seat's kill waits for its process, so the seat stays in the kill until the process is ended below.
  const world = await startedWorld({ isCapping: true });
  const { seat, process } = await liveSeat(world, "agent-1");
  const peer = await hostPeer(world);
  peer.verb("attach_token_mint", { seat });
  await untilUnread(peer, 1);
  expect(okResult(onlyResponse(peer.messages())).seat).toBe(seat);

  const killing = world.features.seats.kill(seat);
  await settled();
  expect(world.features.seats.isAlive(seat)).toBe(true);
  peer.verb("attach_token_mint", { seat });
  await untilUnread(peer, 1);
  expect(errorOf(onlyResponse(peer.messages())).error).toBe("UNKNOWN_SEAT");

  process.exit({ code: undefined, signal: "SIGKILL" });
  await killing;
  await world.server.close();
});
