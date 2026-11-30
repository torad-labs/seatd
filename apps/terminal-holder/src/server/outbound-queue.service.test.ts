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
    expect(made).toBe(SECOND);
    socket.room = Number.MAX_SAFE_INTEGER;
    queue.drained();
    expect(socket.written).toEqual(framesOf([NOTHING, FIRST, SECOND, THIRD, LAST]));
  });

  test("a lazy frame the socket refuses or takes in part resumes in place, ahead of the control frames behind it", () => {
    const socket = fakeSocket(FRAME_BYTES + SECOND);
    const queue = createOutboundQueue(socket.transport);
    queue.sendLazily([frameOf(FIRST), frameOf(SECOND)].values());
    queue.send(frameOf(THIRD));
    queue.send(frameOf(FOURTH));
    expect(queue.unsentBytes()).toBe(FRAME_BYTES - SECOND + FRAME_BYTES + FRAME_BYTES);
    socket.room = FRAME_BYTES - SECOND;
    queue.drained();
    expect(queue.unsentBytes()).toBe(FRAME_BYTES + FRAME_BYTES);
    socket.room = FRAME_BYTES - 1;
    queue.drained();
    socket.room = Number.MAX_SAFE_INTEGER;
    queue.drained();
    expect(socket.written).toEqual(framesOf([FIRST, SECOND, THIRD, FOURTH]));
    expect(queue.unsentBytes()).toBe(0);
  });
});

describe("control priority and flood isolation", () => {
  test("drains high-priority control frames ahead of pending live PTY frames", () => {
    const socket = fakeSocket(0);
    const queue = createOutboundQueue(socket.transport);
    queue.sendLive(TERMINAL_A, frameOf(FIRST));
    queue.sendLive(TERMINAL_A, frameOf(SECOND));
    queue.send(frameOf(CONTROL_FILL));
    socket.room = Number.MAX_SAFE_INTEGER;
    queue.drained();
    expect(socket.written).toEqual(framesOf([CONTROL_FILL, FIRST, SECOND]));
  });

  test("evicts only the flooding terminal's oldest unread frames and notifies once per flood episode", () => {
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
    socket.room = Number.MAX_SAFE_INTEGER;
    queue.drained();
    expect(socket.written).toEqual(framesOf([FIRST, FOURTH, SECOND, FIFTH, THIRD, SIXTH]));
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

  test("dropTerminal frees only that terminal's pending live queue without touching other terminals", () => {
    const socket = fakeSocket(0);
    const queue = createOutboundQueue(socket.transport);
    queue.sendLive(TERMINAL_A, frameOf(FIRST));
    queue.sendLive(TERMINAL_B, frameOf(SECOND));
    expect(queue.dropTerminal(TERMINAL_A)).toBe(FRAME_BYTES);
    expect(queue.terminalUnsentBytes(TERMINAL_A)).toBe(0);
    expect(queue.activeLiveTerminalCount()).toBe(1);
    socket.room = Number.MAX_SAFE_INTEGER;
    queue.drained();
    expect(socket.written).toEqual(framesOf([SECOND]));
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

describe("whenEmpty settlement on clear and close", () => {
  test("clear settles pending whenEmpty waiters even when a partial frame remains in flight", async () => {
    const socket = fakeSocket(1);
    const queue = createOutboundQueue(socket.transport);
    queue.send(frameOf(FIRST));
    queue.send(frameOf(SECOND));
    const emptied = queue.whenEmpty();
    queue.clear();
    await emptied;
    expect(queue.unsentBytes()).toBe(FRAME_BYTES - 1);
  });

  test("closed drops all queued state including partial frames and settles pending whenEmpty waiters", async () => {
    const socket = fakeSocket(1);
    const queue = createOutboundQueue(socket.transport);
    queue.send(frameOf(FIRST));
    queue.sendLive(TERMINAL_A, frameOf(SECOND));
    const emptied = queue.whenEmpty();
    queue.closed();
    await emptied;
    expect(queue.unsentBytes()).toBe(0);
    expect(queue.activeLiveTerminalCount()).toBe(0);
    await queue.whenEmpty();
  });
});
