import { describe, expect, test } from "bun:test";
import { createOutboundQueue } from "./outbound-queue.service.ts";
import type { Transport } from "./socket-listener.port.ts";

/* One connection's outbound frames: order, partial writes, lazy frames, and what a clear keeps. */

const FRAME_BYTES = 4;
const FIRST = 1;
const SECOND = 2;
const THIRD = 3;
const LAST = 9;
const NOTHING = 0;

interface FakeSocket {
  readonly transport: Transport;
  readonly written: number[];
  room: number;
  isEnded: boolean;
  isDestroyed: boolean;
  isGone: boolean;
}

function fakeSocket(room: number): FakeSocket {
  const socket: FakeSocket = {
    written: [],
    room,
    isEnded: false,
    isDestroyed: false,
    isGone: false,
    transport: {
      write: (bytes: Uint8Array): number => {
        if (socket.isGone) {
          throw new Error("the socket is gone");
        }
        const taken = Math.min(socket.room, bytes.byteLength);
        socket.room -= taken;
        socket.written.push(...bytes.subarray(0, taken));
        return taken;
      },
      end: (): void => {
        socket.isEnded = true;
      },
      destroy: (): void => {
        socket.isDestroyed = true;
      },
    },
  };
  return socket;
}

function frameOf(fill: number): Uint8Array {
  return new Uint8Array(FRAME_BYTES).fill(fill);
}

/** The bytes of the frames filled with each of `fills`, in order, as the socket should have them. */
function framesOf(fills: readonly number[]): number[] {
  return fills.flatMap((fill: number): number[] => [...frameOf(fill)]);
}

describe("an outbound queue", () => {
  test("writes frames in order, and resumes a frame the socket took in part when it drains", () => {
    const socket = fakeSocket(FRAME_BYTES + SECOND);
    const queue = createOutboundQueue(socket.transport);
    queue.send(frameOf(FIRST));
    queue.send(frameOf(SECOND));
    expect(queue.unsentBytes()).toBe(FRAME_BYTES - SECOND);
    socket.room = FRAME_BYTES;
    queue.drained();
    expect(socket.written).toEqual(framesOf([FIRST, SECOND]));
    expect(queue.unsentBytes()).toBe(0);
  });

  test("makes lazy frames only when everything before them is written, and counts none before", () => {
    const socket = fakeSocket(0);
    const queue = createOutboundQueue(socket.transport);
    let made = 0;
    const lazy = (function* (): Generator<Uint8Array, undefined> {
      for (const fill of [FIRST, SECOND, THIRD]) {
        made += 1;
        yield frameOf(fill);
      }
      return undefined;
    })();
    queue.send(frameOf(NOTHING));
    queue.sendLazily(lazy);
    queue.send(frameOf(LAST));
    expect(made).toBe(0);
    expect(queue.unsentBytes()).toBe(FRAME_BYTES + FRAME_BYTES);
    socket.room = FRAME_BYTES + FRAME_BYTES;
    queue.drained();
    // The first lazy frame was written, and the second made once the socket took it, to wait at the front.
    expect(made).toBe(SECOND);
    socket.room = Number.MAX_SAFE_INTEGER;
    queue.drained();
    expect(socket.written).toEqual(framesOf([NOTHING, FIRST, SECOND, THIRD, LAST]));
  });

  test("a clear keeps the rest of a frame the socket has begun, and drops the rest", () => {
    const socket = fakeSocket(1);
    const queue = createOutboundQueue(socket.transport);
    queue.send(frameOf(FIRST));
    queue.send(frameOf(SECOND));
    queue.clear();
    expect(queue.unsentBytes()).toBe(FRAME_BYTES - 1);
    queue.send(frameOf(THIRD));
    socket.room = Number.MAX_SAFE_INTEGER;
    queue.drained();
    expect(socket.written).toEqual(framesOf([FIRST, THIRD]));
  });
});

describe("an outbound queue's end", () => {
  test("finish ends the socket once everything queued is written, and whenEmpty settles then", async () => {
    const socket = fakeSocket(0);
    const queue = createOutboundQueue(socket.transport);
    queue.send(frameOf(FIRST));
    queue.finish();
    const emptied = queue.whenEmpty();
    expect(socket.isEnded).toBe(false);
    socket.room = FRAME_BYTES;
    queue.drained();
    await emptied;
    expect(socket.isEnded).toBe(true);
  });

  test("a socket that is gone is destroyed, and takes nothing more", () => {
    const socket = fakeSocket(0);
    const queue = createOutboundQueue(socket.transport);
    socket.isGone = true;
    queue.send(frameOf(FIRST));
    expect(socket.isDestroyed).toBe(true);
    socket.isGone = false;
    socket.room = Number.MAX_SAFE_INTEGER;
    queue.send(frameOf(SECOND));
    expect(socket.written).toEqual([]);
  });
});
