import { describe, expect, test } from "bun:test";
import { buildTokenFrame } from "@seatd/protocol/frame-builders";
import { encodeFrame } from "@seatd/protocol/frame-codec";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { ResponseFrame } from "@seatd/protocol/messages.types";
import {
  ANSWERS_AS_HOST,
  errorOf,
  okResult,
  onlyResponse,
  Peer,
  probeConnection,
  settled,
  untilUnread,
  utf8,
} from "./_connection-peer.ts";
import {
  attachTokenFor,
  hostPeer,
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
  test("an attach token sending a verb outside its set with bad arguments is denied, never told their shape", async () => {
    const world = await startedWorld();
    const { seat } = await liveSeat(world, "agent-1");
    const peer = await tokenPeer(world, attachTokenFor(world, seat));
    peer.verb("declare", { seat });
    await untilUnread(peer, 1);
    expect(errorOf(onlyResponse(peer.messages())).error).toBe("PRINCIPAL_DENIED");
    peer.verb("spawn", { seat: "agent-2" });
    await untilUnread(peer, 1);
    expect(errorOf(onlyResponse(peer.messages())).error).toBe("PRINCIPAL_DENIED");
    await world.server.close();
  });

  test("a seat writing to itself with bad arguments is told they are malformed, and nothing is typed", async () => {
    const world = await startedWorld();
    const { seat, process, token } = await liveSeat(world, "agent-1");
    const peer = await tokenPeer(world, token);
    peer.verb("write", { seat, bytes: 5 });
    await untilUnread(peer, 1);
    expect(errorOf(onlyResponse(peer.messages())).error).toBe("MALFORMED");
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
  test("a malformed frame after auth answers MALFORMED and the connection survives", async () => {
    const world = await startedWorld();
    const peer = await hostPeer(world);
    peer.sendBytes(utf8("hello"));
    await untilUnread(peer, 1);
    expect(errorOf(onlyResponse(peer.messages())).error).toBe("MALFORMED");
    expect(await probeConnection(peer)).toEqual(ANSWERS_AS_HOST);
    await world.server.close();
  });

  test("a frame split across chunks authenticates once whole", async () => {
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
    await world.server.close();
  });

  test("lifetime traffic past the inbound budget still answers, only retained bytes count", async () => {
    const world = await startedWorld();
    const peer = await hostPeer(world);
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
});
