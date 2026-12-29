import { describe, expect, test } from "bun:test";
import { createOutboundQueue, type TerminalFloodNotice } from "./outbound-queue.service.ts";
import type { Transport } from "./socket-listener.port.ts";

/* One connection's outbound frames: control priority, per-terminal live isolation, round-robin and settlement. */

const FRAME_BYTES = 4;
const FIRST = 1;
const SECOND = 2;
const THIRD = 3;
const FOURTH = 4;
const FIFTH = 5;
const SIXTH = 6;
const LAST = 9;
const NOTHING = 0;
const CONTROL_FILL = 99;
const TERMINAL_A = 1;
const TERMINAL_B = 2;
const TWO_FRAMES: number = FRAME_BYTES * 2;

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
  test("finish waits for the last partial frame before ending the socket and settling whenEmpty", async () => {
    const socket = fakeSocket(FRAME_BYTES + SECOND);
    const queue = createOutboundQueue(socket.transport);
    queue.send(frameOf(FIRST));
    queue.send(frameOf(SECOND));
    queue.finish();
    const emptied = queue.whenEmpty();
    expect(socket.isEnded).toBe(false);
    expect(queue.unsentBytes()).toBe(FRAME_BYTES - SECOND);
    socket.room = FRAME_BYTES;
    queue.drained();
    await emptied;
    expect(socket.isEnded).toBe(true);
    expect(socket.written).toEqual(framesOf([FIRST, SECOND]));
    expect(queue.unsentBytes()).toBe(0);
  });

  test("clear preserves the partial frame but a later close drops even partial and live output", async () => {
    const socket = fakeSocket(1);
    const queue = createOutboundQueue(socket.transport);
    queue.send(frameOf(FIRST));
    queue.send(frameOf(SECOND));
    const emptied = queue.whenEmpty();
    queue.clear();
    await emptied;
    expect(queue.unsentBytes()).toBe(FRAME_BYTES - 1);
    queue.send(frameOf(THIRD));
    socket.room = Number.MAX_SAFE_INTEGER;
    queue.drained();
    expect(socket.written).toEqual(framesOf([FIRST, THIRD]));
    socket.room = 1;
    queue.send(frameOf(FOURTH));
    queue.sendLive(TERMINAL_A, frameOf(FIFTH));
    const pending = queue.whenEmpty();
    expect(queue.unsentBytes()).toBe(TWO_FRAMES - 1);
    queue.closed();
    await pending;
    expect(queue.unsentBytes()).toBe(0);
    expect(queue.activeLiveTerminalCount()).toBe(0);
    await queue.whenEmpty();
  });
});

describe("an outbound queue's lazy frames", () => {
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
    // The socket refused the second lazy frame whole. Take it in two parts before the last control frame.
    expect(made).toBe(SECOND);
    expect(queue.unsentBytes()).toBe(TWO_FRAMES);
    socket.room = 1;
    queue.drained();
    expect(made).toBe(SECOND);
    expect(queue.unsentBytes()).toBe(TWO_FRAMES - 1);
    socket.room = FRAME_BYTES - 1;
    queue.drained();
    expect(queue.unsentBytes()).toBe(TWO_FRAMES);
    socket.room = Number.MAX_SAFE_INTEGER;
    queue.drained();
    expect(socket.written).toEqual(framesOf([NOTHING, FIRST, SECOND, THIRD, LAST]));
    expect(queue.unsentBytes()).toBe(0);
  });
});

describe("flood isolation", () => {
  test("flood eviction, repeat notices and terminal removal never touch another terminal's live queue", () => {
    const socket = fakeSocket(0);
    const notices: TerminalFloodNotice[] = [];
    const queue = createOutboundQueue(socket.transport, {
      maxTerminalUnsentBytes: TWO_FRAMES,
      onTerminalFlood: (notice: TerminalFloodNotice): void => {
        notices.push(notice);
      },
    });
    queue.sendLive(TERMINAL_A, frameOf(FIRST));
    queue.sendLive(TERMINAL_A, frameOf(SECOND));
    queue.sendLive(TERMINAL_B, frameOf(LAST));
    queue.sendLive(TERMINAL_A, frameOf(THIRD));
    queue.sendLive(TERMINAL_A, frameOf(FOURTH));
    expect(notices).toEqual([{ terminalId: TERMINAL_A, droppedBytes: FRAME_BYTES }]);
    expect(queue.terminalUnsentBytes(TERMINAL_A)).toBe(TWO_FRAMES);
    expect(queue.terminalUnsentBytes(TERMINAL_B)).toBe(FRAME_BYTES);
    socket.room = Number.MAX_SAFE_INTEGER;
    queue.drained();
    expect(socket.written).toEqual(framesOf([THIRD, FOURTH, LAST]));
    expect(queue.activeLiveTerminalCount()).toBe(0);
    socket.room = 0;
    queue.sendLive(TERMINAL_A, frameOf(FIRST));
    queue.sendLive(TERMINAL_A, frameOf(SECOND));
    queue.sendLive(TERMINAL_A, frameOf(THIRD));
    expect(notices).toHaveLength(2);
    queue.sendLive(TERMINAL_B, frameOf(SECOND));
    expect(queue.dropTerminal(TERMINAL_A)).toBe(TWO_FRAMES);
    expect(queue.terminalUnsentBytes(TERMINAL_A)).toBe(0);
    expect(queue.activeLiveTerminalCount()).toBe(1);
    socket.room = Number.MAX_SAFE_INTEGER;
    queue.drained();
    expect(socket.written).toEqual(framesOf([THIRD, FOURTH, LAST, SECOND]));
  });

  test("output a terminal writes after its exit never evicts the exit, however often it floods", () => {
    const socket = fakeSocket(0);
    const queue = createOutboundQueue(socket.transport, { maxTerminalUnsentBytes: TWO_FRAMES });
    queue.sendLive(TERMINAL_A, frameOf(FIRST));
    expect(queue.appendExit(TERMINAL_A, frameOf(LAST))).toBe(true);
    for (const fill of [SECOND, THIRD, FOURTH]) {
      queue.sendLive(TERMINAL_A, frameOf(fill));
      expect(queue.terminalUnsentBytes(TERMINAL_A)).toBe(TWO_FRAMES);
    }
    socket.room = Number.MAX_SAFE_INTEGER;
    queue.drained();
    expect(socket.written).toEqual(framesOf([LAST, FOURTH]));
    expect(queue.unsentBytes()).toBe(0);
  });
});

describe("fair round-robin and terminal cleanup", () => {
  test("drains concurrent terminals in fair round-robin turns bounded by the quantum", () => {
    const socket = fakeSocket(0);
    const queue = createOutboundQueue(socket.transport, { roundRobinQuantumBytes: FRAME_BYTES });
    queue.sendLive(TERMINAL_A, frameOf(FIRST));
    queue.sendLive(TERMINAL_A, frameOf(SECOND));
    queue.sendLive(TERMINAL_A, frameOf(THIRD));
    queue.sendLive(TERMINAL_B, frameOf(FOURTH));
    queue.sendLive(TERMINAL_B, frameOf(FIFTH));
    queue.sendLive(TERMINAL_B, frameOf(SIXTH));
    queue.send(frameOf(CONTROL_FILL));
    socket.room = Number.MAX_SAFE_INTEGER;
    queue.drained();
    expect(socket.written).toEqual(framesOf([CONTROL_FILL, FIRST, FOURTH, SECOND, FIFTH, THIRD, SIXTH]));
    expect(queue.activeLiveTerminalCount()).toBe(0);
  });

  test("rotates to the next terminal after a partial live frame finishes", () => {
    const socket = fakeSocket(0);
    const queue = createOutboundQueue(socket.transport, { roundRobinQuantumBytes: TWO_FRAMES });
    queue.sendLive(TERMINAL_A, frameOf(FIRST));
    queue.sendLive(TERMINAL_A, frameOf(SECOND));
    queue.sendLive(TERMINAL_B, frameOf(THIRD));
    socket.room = 1;
    queue.drained();
    socket.room = Number.MAX_SAFE_INTEGER;
    queue.drained();
    expect(socket.written).toEqual(framesOf([FIRST, THIRD, SECOND]));
  });
});

describe("an outbound queue's end", () => {
  test("a socket that is gone is destroyed, settles whenEmpty waiters, and takes nothing more", async () => {
    const socket = fakeSocket(0);
    const errors: unknown[] = [];
    const queue = createOutboundQueue(socket.transport, {
      onWriteError: (error: unknown): void => {
        errors.push(error);
      },
    });
    queue.send(frameOf(FIRST));
    const emptied = queue.whenEmpty();
    socket.isGone = true;
    queue.drained();
    await emptied;
    expect(socket.isDestroyed).toBe(true);
    expect(errors).toHaveLength(1);
    expect(queue.unsentBytes()).toBe(0);
    await queue.whenEmpty();
    socket.isGone = false;
    socket.room = Number.MAX_SAFE_INTEGER;
    queue.send(frameOf(SECOND));
    expect(socket.written).toEqual([]);
  });
});
