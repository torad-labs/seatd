import { describe, expect, test } from "bun:test";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { SeatName } from "#kernel/seat-name.ts";
import { errorOf, okResult, onlyResponse, type Peer, untilUnread } from "./_connection-peer.ts";
import {
  hostPeer,
  liveSeat,
  peerOnToken,
  startedWorld,
  tokenPeer,
  typedInto,
  type World,
} from "./_connection-world.ts";

/** One `attach_write` row, flattened: the seat and episode it names, then the journal body's fields. */
interface AttachWriteRow {
  readonly [field: string]: JsonValue | undefined;
}

/** A human's attach connection, on a token minted for it the way `mintAttachToken` mints one. */
async function humanPeer(
  world: World,
  seat: SeatName,
): Promise<{ readonly peer: Peer; readonly mintId: string }> {
  const minted = world.features.access.mintAttachToken({
    requester: { kind: "host" },
    seat,
    isSeatLive: true,
    isQuiesced: false,
  });
  if (!minted.ok) {
    throw new Error(`mint refused: ${minted.error.kind}`);
  }
  const { peer, reply } = await peerOnToken(world, minted.value.token);
  if (!reply.ok) {
    throw new Error(`the human's attach token was refused: ${reply.error}`);
  }
  return { peer, mintId: minted.value.mintId };
}

/** The `attach_write` rows the journal holds, as the attribution writer appended them. */
function attachWrites(world: World): readonly AttachWriteRow[] {
  const rows: AttachWriteRow[] = [];
  for (const entry of world.features.journal.all()) {
    if (entry.kind === "attach_write") {
      rows.push({ seat: entry.seat, episode: entry.episode, ...entry.body });
    }
  }
  return rows;
}

async function wrote(peer: Peer, seat: SeatName, bytes: string): Promise<void> {
  peer.verb("write", { seat, bytes });
  await untilUnread(peer, 1);
  okResult(onlyResponse(peer.messages()));
}

describe("attach write attribution", () => {
  test("a human write is attributed with its mint and decoded byte count", async () => {
    const world = await startedWorld();
    const { seat, process, episode } = await liveSeat(world, "builder-a", { episodeLabel: "episode-one" });
    const { peer, mintId } = await humanPeer(world, seat);
    await wrote(peer, seat, "ls\n");
    expect(attachWrites(world)).toEqual([{ seat, episode, principalMintId: mintId, byteCount: 3 }]);
    expect(typedInto(process)).toBe("ls\n");
    await world.server.close();
  });

  test("host and seat writes are not attributed", async () => {
    const world = await startedWorld();
    const { seat, process, token } = await liveSeat(world, "builder-a", { episodeLabel: "episode-one" });
    await wrote(await hostPeer(world), seat, "ls\n");
    await wrote(await tokenPeer(world, token), seat, "pwd\n");
    expect(attachWrites(world)).toEqual([]);
    expect(typedInto(process)).toBe("ls\npwd\n");
    await world.server.close();
  });

  test("an unlabeled seat takes the write with no attribution", async () => {
    const world = await startedWorld();
    const { seat, process } = await liveSeat(world, "builder-a");
    const { peer } = await humanPeer(world, seat);
    await wrote(peer, seat, "ls\n");
    expect(attachWrites(world)).toEqual([]);
    expect(typedInto(process)).toBe("ls\n");
    await world.server.close();
  });
});

describe("attach write attribution across failures and connections", () => {
  test("a journal failure refuses the write before any bytes reach the seat", async () => {
    const world = await startedWorld();
    const { seat, process } = await liveSeat(world, "builder-a", { episodeLabel: "episode-one" });
    const { peer } = await humanPeer(world, seat);
    world.features.journal.isRefusingAppends = true;
    peer.verb("write", { seat, bytes: "ls\n" });
    await untilUnread(peer, 1);
    expect(errorOf(onlyResponse(peer.messages())).error).toBe("SPAWN_FAILED");
    expect(typedInto(process)).toBe("");
    // The journal came back: the retry is journaled, since the failed append left no marker.
    world.features.journal.isRefusingAppends = false;
    await wrote(peer, seat, "ls\n");
    expect(attachWrites(world)).toHaveLength(1);
    expect(typedInto(process)).toBe("ls\n");
    await world.server.close();
  });

  test("a second write in the same episode adds no row", async () => {
    const world = await startedWorld();
    const { seat, process } = await liveSeat(world, "builder-a", { episodeLabel: "episode-one" });
    const { peer } = await humanPeer(world, seat);
    await wrote(peer, seat, "ls\n");
    await wrote(peer, seat, "pwd\n");
    expect(attachWrites(world)).toHaveLength(1);
    expect(typedInto(process)).toBe("ls\npwd\n");
    await world.server.close();
  });

  test("each human connection is attributed on its own, and closing one keeps the other's mark", async () => {
    const world = await startedWorld();
    const { seat } = await liveSeat(world, "builder-a", { episodeLabel: "episode-one" });
    const first = await humanPeer(world, seat);
    const second = await humanPeer(world, seat);
    await wrote(first.peer, seat, "ls\n");
    await wrote(second.peer, seat, "ls\n");
    expect(attachWrites(world).map((row) => row.principalMintId)).toEqual([first.mintId, second.mintId]);
    // The closed connection's token was single use, so nothing it marked can be needed again.
    first.peer.connection.hooks.closed();
    await wrote(second.peer, seat, "ls\n");
    expect(attachWrites(world)).toHaveLength(2);
    await world.server.close();
  });
});
