import { describe, expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { FRAME_HEADER_BYTES, MAX_FRAME_BYTES } from "@seatd/protocol/limits";
import { MAX_SEAT_TAGS_BYTES, seatTagsByteLength } from "@seatd/protocol/seat-classification";
import {
  arrayOf,
  errorOf,
  hostPeer,
  objectOf,
  okResult,
  onlyResponse,
  startedWorld,
  stringOf,
  untilUnread,
} from "./_daemon-server-world.ts";

const DEFAULT_MAX_SEATS = 64;
const CEILING_MAX_SEATS = 256;
const MIXED_EMOJI_COUNT = 45;
const MIXED_NOTE_LENGTH = 52;
const OVER_EMOJI_COUNT = 65;
const OVER_ESCAPE_COUNT = 125;
const EPISODE_LABEL_LENGTH = 850;
const DEFAULT_CLASSIFICATION_BYTES_PER_ROW = 49;
const LABEL_INDEX_PAD = 3;

/** Mixes 4-byte UTF-8 characters and JSON-escaped quotes/backslashes right up to `MAX_SEAT_TAGS_BYTES`. */
const MAX_MIXED_TAGS = Object.freeze({
  run: `${"😀".repeat(MIXED_EMOJI_COUNT)}\\"`,
  note: "a".repeat(MIXED_NOTE_LENGTH),
});
const OVER_EMOJI_TAGS = Object.freeze({ note: "😀".repeat(OVER_EMOJI_COUNT) });
const OVER_ESCAPE_TAGS = Object.freeze({ note: '"'.repeat(OVER_ESCAPE_COUNT) });

async function spawnAndListMaxTaggedSeats(seatCount: number): Promise<{
  readonly frameBytes: number;
  readonly rowCount: number;
  readonly lastRow: JsonObject;
}> {
  const world = await startedWorld({ maxSeats: seatCount });
  const peer = await hostPeer(world);
  peer.messages();
  for (let index = 0; index < seatCount; index += 1) {
    peer.verb("spawn", {
      seat: `worker-${index}`,
      provider: "claude",
      kind: "worker",
      ephemeral: true,
      tags: MAX_MIXED_TAGS,
    });
    await untilUnread(peer, 1);
    okResult(onlyResponse(peer.messages()));
  }

  const beforeListBytes = peer.connection.transport.writtenBytes().byteLength;
  peer.verb("list");
  await untilUnread(peer, 1);
  const frameBytes =
    peer.connection.transport.writtenBytes().byteLength - beforeListBytes - FRAME_HEADER_BYTES;
  const rows = arrayOf(okResult(onlyResponse(peer.messages())).seats ?? []);
  const lastRow = objectOf(rows.at(-1) ?? null);
  await world.server.close();
  return { frameBytes, rowCount: rows.length, lastRow };
}

describe("list roster frame limit with maximally tagged seats", () => {
  test.each([
    ["default ceiling", DEFAULT_MAX_SEATS],
    ["SEATD_MAX_SEATS ceiling", CEILING_MAX_SEATS],
  ])("lists %s (%i) maximally tagged workers inside one frame", async (_label, seatCount) => {
    expect(seatTagsByteLength(MAX_MIXED_TAGS)).toBeLessThanOrEqual(MAX_SEAT_TAGS_BYTES);
    const listed = await spawnAndListMaxTaggedSeats(seatCount);
    expect(listed.frameBytes).toBeLessThanOrEqual(MAX_FRAME_BYTES);
    expect(listed.rowCount).toBe(seatCount);
    expect(stringOf(listed.lastRow.seat)).toBe(`worker-${seatCount - 1}`);
    expect(listed.lastRow.kind).toBe("worker");
    expect(listed.lastRow.ephemeral).toBe(true);
    expect(listed.lastRow.tags).toEqual(MAX_MIXED_TAGS);
  });

  test("refuses spawn requests whose tags exceed the serialized UTF-8 byte cap", async () => {
    const world = await startedWorld({ maxSeats: DEFAULT_MAX_SEATS });
    const peer = await hostPeer(world);
    peer.messages();
    for (const tags of [OVER_EMOJI_TAGS, OVER_ESCAPE_TAGS]) {
      peer.verb("spawn", { seat: "worker-over", provider: "claude", tags });
      await untilUnread(peer, 1);
      expect(errorOf(onlyResponse(peer.messages())).error).toBe("MALFORMED");
    }
    expect(world.features.launcher.processes).toEqual([]);
    await world.server.close();
  });
});

describe("list roster compatibility fallback", () => {
  test("omits default classification fields when a large unclassified roster would otherwise overflow one frame", async () => {
    const world = await startedWorld({ maxSeats: CEILING_MAX_SEATS });
    const peer = await hostPeer(world);
    peer.messages();
    for (let index = 0; index < CEILING_MAX_SEATS; index += 1) {
      const prefix = `ep-${String(index).padStart(LABEL_INDEX_PAD, "0")}-`;
      const episodeLabel = `${prefix}${"x".repeat(EPISODE_LABEL_LENGTH - prefix.length)}`;
      const isCanary = index === CEILING_MAX_SEATS - 1;
      let extra: JsonObject = {};
      if (isCanary) {
        extra = { kind: "worker", ephemeral: true, tags: { role: "canary" } };
      }
      peer.verb("spawn", { seat: `seat-${index}`, provider: "claude", episodeLabel, ...extra });
      await untilUnread(peer, 1);
      okResult(onlyResponse(peer.messages()));
    }

    const beforeListBytes = peer.connection.transport.writtenBytes().byteLength;
    peer.verb("list");
    await untilUnread(peer, 1);
    const frameBytes =
      peer.connection.transport.writtenBytes().byteLength - beforeListBytes - FRAME_HEADER_BYTES;
    const rows = arrayOf(okResult(onlyResponse(peer.messages())).seats ?? []);
    const firstRow = objectOf(rows[0] ?? null);
    const lastRow = objectOf(rows.at(-1) ?? null);
    await world.server.close();

    expect(frameBytes).toBeLessThanOrEqual(MAX_FRAME_BYTES);
    expect(frameBytes + (CEILING_MAX_SEATS - 1) * DEFAULT_CLASSIFICATION_BYTES_PER_ROW).toBeGreaterThan(
      MAX_FRAME_BYTES,
    );
    expect(rows).toHaveLength(CEILING_MAX_SEATS);
    expect(firstRow).not.toHaveProperty("kind");
    expect(firstRow).not.toHaveProperty("ephemeral");
    expect(firstRow).not.toHaveProperty("tags");
    expect(lastRow.kind).toBe("worker");
    expect(lastRow.ephemeral).toBe(true);
    expect(lastRow.tags).toEqual({ role: "canary" });
  });
});
