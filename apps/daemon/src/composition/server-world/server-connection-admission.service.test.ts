import { describe, expect, test } from "bun:test";
import { buildTokenFrame, buildVerbFrame } from "@seatd/protocol/frame-builders";
import { encodeFrame } from "@seatd/protocol/frame-codec";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { ResponseFrame } from "@seatd/protocol/messages.types";
import { errorOf, okResult, onlyResponse, Peer, settled, untilUnread, utf8 } from "./_connection-peer.ts";
import {
  attachTokenFor,
  liveSeat,
  refusalOf,
  startedWorld,
  tokenPeer,
  typedInto,
} from "./_connection-world.ts";

// A frame's first bytes, which a connection holds until the rest arrives.
const FRAME_PREFIX_BYTES = 3;
// whoami takes no arguments, so a frame's padding is ignored and each frame answers. Five frames of
// this size on each side of the malformed chunk are ~2.4MiB of lifetime traffic, past the 2MiB
// shared budget.
const LARGE_FRAME_PAD_CHARS = 240_000;
const LARGE_FRAMES_EACH_SIDE = 5;
/** Most of the five seconds an unfinished frame has: two such waits pass its deadline, and one does not. */
const MOST_OF_FRAME_DEADLINE_MS = 4000;

/** What a reply says: the seat a success names, the code of a refusal. */
function answerOf(response: ResponseFrame): JsonValue | undefined {
  if (response.ok) {
    return okResult(response).seat;
  }
  return errorOf(response).error;
}

/** The answers of `count` calls to a connection that answers as the host. */
function answeredAsHost(count: number): string[] {
  return Array.from({ length: count }, (): string => "host");
}

/** Sends `count` whoami frames, each padded to a large frame. */
function sendLargeWhoamis(peer: Peer, count: number): void {
  const pad = "x".repeat(LARGE_FRAME_PAD_CHARS);
  for (let index = 0; index < count; index += 1) {
    peer.verb("whoami", { pad });
  }
}

describe("who may call a verb is judged before its arguments", () => {
  test("for the same seat, attach scope is checked before parsing while a seat is told its error", async () => {
    const world = await startedWorld();
    const { seat, process, token } = await liveSeat(world, "agent-1");
    const attached = await tokenPeer(world, attachTokenFor(world, seat));
    const owner = await tokenPeer(world, token);
    attached.verb("declare", { seat });
    attached.verb("spawn", { seat: "agent-2" });
    owner.verb("write", { seat, bytes: 5 });
    await Promise.all([untilUnread(attached, 2), untilUnread(owner, 1)]);
    expect(attached.messages().map((message) => errorOf(onlyResponse([message])).error)).toEqual([
      "PRINCIPAL_DENIED",
      "PRINCIPAL_DENIED",
    ]);
    expect(errorOf(onlyResponse(owner.messages())).error).toBe("MALFORMED");
    expect(typedInto(process)).toBe("");
    await world.server.close();
  });
});

describe("a refused token", () => {
  test("is logged with why it was refused, and the token itself never reaches the log", async () => {
    const world = await startedWorld();
    expect(await refusalOf(world, "no-such-token")).toBe("PRINCIPAL_DENIED");
    expect(await refusalOf(world, "")).toBe("PRINCIPAL_DENIED");
    const refusals = world.logger.lines().filter((line) => line.message === "token refused");
    expect(refusals.map((line) => line.fields)).toEqual([{ cause: "tokenUnknown" }, { cause: "tokenEmpty" }]);
    expect(JSON.stringify(world.logger.lines())).not.toContain("no-such-token");
    await world.server.close();
  });
});

describe("framing on the connection", () => {
  test("a split handshake admits traffic beyond the lifetime budget, counting only retained bytes", async () => {
    const world = await startedWorld();
    const peer = new Peer(world.listener.openConnection());
    const encoded = encodeFrame(buildTokenFrame(world.features.hostToken()));
    if (!encoded.ok) {
      throw new Error("test frame too large");
    }
    peer.sendBytes(encoded.value.subarray(0, FRAME_PREFIX_BYTES));
    await settled();
    expect(peer.unreadCount()).toBe(0);
    peer.sendBytes(encoded.value.subarray(FRAME_PREFIX_BYTES));
    await untilUnread(peer, 1);
    expect(okResult(onlyResponse(peer.messages())).authenticated).toBe(true);
    sendLargeWhoamis(peer, LARGE_FRAMES_EACH_SIDE);
    // A malformed chunk between the large frames: its bytes are consumed, not held.
    peer.sendBytes(utf8("hello"));
    sendLargeWhoamis(peer, LARGE_FRAMES_EACH_SIDE);
    await untilUnread(peer, LARGE_FRAMES_EACH_SIDE * 2 + 1);
    const answers = peer.messages().map((message, index) => {
      if (message.kind !== "response") {
        throw new Error(`expected a reply at index ${index}`);
      }
      return answerOf(message.response);
    });
    expect(answers).toEqual([
      ...answeredAsHost(LARGE_FRAMES_EACH_SIDE),
      "MALFORMED",
      ...answeredAsHost(LARGE_FRAMES_EACH_SIDE),
    ]);
    expect(peer.connection.transport.isDestroyed).toBe(false);
    await world.server.close();
  });

  test("each unfinished frame has the whole deadline, which more bytes of the same frame do not extend", async () => {
    const world = await startedWorld();
    const peer = await tokenPeer(world, world.features.hostToken());
    const encoded = encodeFrame(buildVerbFrame("whoami"));
    if (!encoded.ok) {
      throw new Error("test frame too large");
    }
    const head = encoded.value.subarray(0, FRAME_PREFIX_BYTES);
    const restAndNextHead = new Uint8Array(encoded.value.byteLength);
    restAndNextHead.set(encoded.value.subarray(FRAME_PREFIX_BYTES));
    restAndNextHead.set(head, encoded.value.byteLength - FRAME_PREFIX_BYTES);

    peer.sendBytes(head);
    world.clock.advance(MOST_OF_FRAME_DEADLINE_MS);
    peer.sendBytes(restAndNextHead);
    await untilUnread(peer, 1);
    expect(answerOf(onlyResponse(peer.messages()))).toBe("host");
    world.clock.advance(MOST_OF_FRAME_DEADLINE_MS);
    expect(peer.connection.transport.isDestroyed).toBe(false);

    peer.sendBytes(encoded.value.subarray(FRAME_PREFIX_BYTES, FRAME_PREFIX_BYTES + 1));
    world.clock.advance(MOST_OF_FRAME_DEADLINE_MS);
    expect(peer.connection.transport.isDestroyed).toBe(true);
    await world.server.close();
  });
});
