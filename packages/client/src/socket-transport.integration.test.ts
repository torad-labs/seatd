import { describe, expect, test } from "bun:test";
import { type DecodedFrame, encodeFrame } from "@seatd/protocol/frame-codec";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { openSocketTransport, type SocketTransport } from "./socket-transport.ts";

/**
 * The transport against a real unix socket. The daemon side is a bare listener that writes frames and
 * keeps what the socket would not take, the way the daemon's outbound queue does. Integration tests run
 * concurrently, so each test stops what it started itself.
 */

/** How long a wait for the socket may last before the test fails. */
const WAIT_TIMEOUT_MS = 5000;
/** The radix of the random suffix that keeps each test's socket apart: digits and letters. */
const SUFFIX_RADIX = 36;
/** What a test sleeps to let the connection settle before it pauses reads. */
const SETTLE_MS = 10;
/** What a test sleeps with reads paused, to show that nothing arrives. */
const PAUSED_QUIET_MS = 50;
/** The frames one flood sends, and the bytes of each: 64 KiB. */
const FLOOD_FRAMES = 200;
const FLOOD_FRAME_BYTES = 65_536;
/** The time the flooding test is given, which is its own, longer than bun's default. */
const FLOOD_TEST_TIMEOUT_MS = 10_000;

interface FloodShape {
  readonly count: number;
  readonly size: number;
}

interface FloodingPeer {
  readonly socketPath: string;
  stop(): void;
  /** Bytes the socket did not take yet: the daemon's side seeing that this client stopped reading. */
  readonly unsentBytes: number;
  /** Writes `count` frames of `size` bytes each, numbered, and keeps what the socket refuses for its drain. */
  flood(shape: FloodShape): void;
}

/** The index a flooded frame carries, which `flood` numbers each frame with. */
function indexOfPayload(payload: JsonValue): number {
  if (
    typeof payload === "object" &&
    payload !== null &&
    "index" in payload &&
    typeof payload.index === "number"
  ) {
    return payload.index;
  }
  throw new Error("a flooded frame carried no index");
}

async function waitFor(isDone: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  while (!isDone()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await Bun.sleep(2);
  }
}

function startFloodingPeer(): FloodingPeer {
  const socketPath = `${Bun.env.TMPDIR ?? "/tmp"}/seatd-transport-${Math.random().toString(SUFFIX_RADIX).slice(2)}.sock`;
  const queued: Uint8Array[] = [];
  let peer: { write(bytes: Uint8Array): number } | undefined;
  const sendQueued = (): void => {
    if (peer === undefined) {
      return;
    }
    while (queued.length > 0) {
      const [head] = queued;
      if (head === undefined) {
        return;
      }
      const written = peer.write(head);
      if (written < head.byteLength) {
        queued[0] = head.subarray(Math.max(written, 0));
        return;
      }
      queued.shift();
    }
  };
  const server = Bun.listen({
    unix: socketPath,
    socket: {
      binaryType: "uint8array",
      open(socket: Bun.Socket<undefined>): void {
        peer = socket;
      },
      data(): void {
        // The client writes nothing in these tests, so there is nothing to read.
      },
      drain(): void {
        sendQueued();
      },
    },
  });
  return {
    socketPath,
    stop: () => server.stop(true),
    get unsentBytes(): number {
      return queued.reduce((total, bytes) => total + bytes.byteLength, 0);
    },
    flood({ count, size }: FloodShape): void {
      for (let index = 0; index < count; index += 1) {
        const encoded = encodeFrame({ index, fill: "x".repeat(size) });
        if (encoded.ok) {
          queued.push(encoded.value);
        }
      }
      sendQueued();
    },
  };
}

async function openTo(
  peer: FloodingPeer,
): Promise<{ readonly transport: SocketTransport; readonly indexes: number[] }> {
  const indexes: number[] = [];
  const opened = await openSocketTransport({
    socketPath: peer.socketPath,
    onFrame: (frame: DecodedFrame): void => {
      if (frame.kind === "payload") {
        indexes.push(indexOfPayload(frame.payload));
      }
    },
    onClose: () => undefined,
  });
  if (!opened.ok) {
    throw new Error(`the transport did not open: ${opened.error.reason}`);
  }
  return { transport: opened.value, indexes };
}

describe("socket transport reads", () => {
  test(
    "paused, it hands over nothing and the daemon's side sees the socket back up; resumed, every frame arrives in order",
    async () => {
      const peer = startFloodingPeer();
      const { transport, indexes } = await openTo(peer);
      try {
        await Bun.sleep(SETTLE_MS);
        transport.pauseReads();
        peer.flood({ count: FLOOD_FRAMES, size: FLOOD_FRAME_BYTES });
        await waitFor(() => peer.unsentBytes > 0, "the socket to back up");
        await Bun.sleep(PAUSED_QUIET_MS);
        expect(indexes).toEqual([]);
        transport.resumeReads();
        await waitFor(() => indexes.length === FLOOD_FRAMES, "every frame");
        expect(indexes).toEqual(Array.from({ length: FLOOD_FRAMES }, (_unused, index) => index));
      } finally {
        transport.close();
        peer.stop();
      }
    },
    FLOOD_TEST_TIMEOUT_MS,
  );

  test("pausing and resuming a closed transport does nothing", async () => {
    const peer = startFloodingPeer();
    const { transport } = await openTo(peer);
    try {
      transport.close();
      await waitFor(() => !transport.isOpen, "the close");
      expect(() => transport.pauseReads()).not.toThrow();
      expect(() => transport.resumeReads()).not.toThrow();
    } finally {
      peer.stop();
    }
  });
});
