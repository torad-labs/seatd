import { describe, expect, test } from "bun:test";
import {
  ANSWERS_AS_HOST,
  attachAckOf,
  drainTransport,
  errorOf,
  joinedOutput,
  leadingResponse,
  onlyEvent,
  onlyResponse,
  outputChunk,
  probeConnection,
  settled,
  stallTransport,
  untilUnread,
  utf8,
} from "./_connection-peer.ts";
import {
  attachedPeer,
  hostPeer,
  liveSeat,
  printed,
  type SeatProcess,
  startedWorld,
} from "./_connection-world.ts";

// What a raw attach's observer queue holds: 256 frames, and the replay ring a seat retains past it.
const OVERFLOWING_OUTPUTS = 300;
// Writes a peer takes nothing of, enough that the queue behind them fills.
const REPLAY_STALLED_WRITES = 1000;
const OVERFLOW_STALLED_WRITES = 600;
// Retained output and the complete paint share one bounded startup batch after the ack.
const ACK_AND_REPLAY = 2;
const ACK_DIVERGENCE_AND_MODES = 3;
// JSON writes each control byte as six, so a read of this many is far past one 256 KiB frame.
const PAST_FRAME_CAP_CHARS = 60_000;
// The next write takes only this prefix of the first output frame.
const FIRST_FRAME_PREFIX_BYTES = 5;
// SIGSEGV's number, as a crash reaches the peer.
const SIGSEGV_NUMBER = 11;

/** The seat prints `count` lines, each as a read of its own. */
function emitLines(process: SeatProcess, count: number): void {
  for (let index = 0; index < count; index += 1) {
    process.emit(utf8(`line-${index}`));
  }
}

describe("a raw attach", () => {
  test("streams output to its peer in order", async () => {
    const world = await startedWorld();
    const { seat, process } = await liveSeat(world, "agent-1");
    const peer = await attachedPeer(world, seat);
    process.emit(utf8("first"));
    process.emit(utf8("second"));
    await untilUnread(peer, 2);
    await settled();
    const events = peer.messages();
    expect(events).toHaveLength(2);
    expect(outputChunk(onlyEvent(events, 0))).toBe("first");
    expect(outputChunk(onlyEvent(events, 1))).toBe("second");
    await world.server.close();
  });

  test("the ack precedes retained replay, in order", async () => {
    const world = await startedWorld();
    const { seat, process } = await liveSeat(world, "agent-1");
    // An already-populated replay ring: retained before the attach verb ever runs.
    process.emit(utf8("first"));
    process.emit(utf8("second"));
    await settled();
    const peer = await hostPeer(world);
    peer.verb("attach", { seat });
    await untilUnread(peer, ACK_AND_REPLAY);
    await settled();
    const messages = peer.messages();
    expect(messages).toHaveLength(ACK_AND_REPLAY);
    expect(attachAckOf(leadingResponse(messages, "the attach ack")).seat).toBe("agent-1");
    const output = joinedOutput(messages.slice(1));
    expect(output).toStartWith("firstsecond");
    expect(output).toContain("\u001b[24;1H");
    await world.server.close();
  });
});

describe("a raw attach that ends or is refused", () => {
  test("an exit reaches the peer and ends its stream", async () => {
    const world = await startedWorld();
    const { seat, process } = await liveSeat(world, "agent-1");
    const peer = await attachedPeer(world, seat);
    process.exit({ code: 0, signal: undefined });
    await untilUnread(peer, 1);
    const event = onlyEvent(peer.messages(), 0);
    if (event.kind !== "exit") {
      throw new Error(`expected an exit, got ${event.kind}`);
    }
    expect(event.seat).toBe("agent-1");
    expect(event.exitCode).toBe(0);
    // The next seat under the name prints, and the ended stream hears none of it.
    const next = await liveSeat(world, "agent-1");
    await printed(next.process, "after the end");
    expect(peer.unreadCount()).toBe(0);
    await world.server.close();
  });

  test("attaching a seat with no screen is refused and the connection survives", async () => {
    const world = await startedWorld();
    const peer = await hostPeer(world);
    peer.verb("attach", { seat: "ghost-9" });
    await untilUnread(peer, 1);
    expect(errorOf(onlyResponse(peer.messages())).error).toBe("UNKNOWN_SEAT");
    expect(await probeConnection(peer)).toEqual(ANSWERS_AS_HOST);
    await world.server.close();
  });
});

describe("a raw attach's exits and large reads", () => {
  test("a crash reaches the peer as its signal's number, never as a clean exit", async () => {
    const world = await startedWorld();
    const { seat, process } = await liveSeat(world, "agent-1");
    const peer = await attachedPeer(world, seat);
    process.exit({ code: undefined, signal: "SIGSEGV" });
    await untilUnread(peer, 1);
    expect(onlyEvent(peer.messages(), 0)).toEqual({
      kind: "exit",
      seat: "agent-1",
      exitCode: 0,
      signal: SIGSEGV_NUMBER,
    });
    await world.server.close();
  });

  test("one read past the frame cap streams across frames that join back whole", async () => {
    const world = await startedWorld();
    const { seat, process } = await liveSeat(world, "agent-1");
    const peer = await attachedPeer(world, seat);
    const read = "\u0001".repeat(PAST_FRAME_CAP_CHARS);
    await printed(process, read);
    expect(peer.connection.transport.isDestroyed).toBe(false);
    const messages = peer.messages();
    expect(messages.length).toBeGreaterThan(1);
    expect(joinedOutput(messages)).toBe(read);
    // The stream goes on after it.
    await printed(process, "next");
    expect(outputChunk(onlyEvent(peer.messages(), 0))).toBe("next");
    await world.server.close();
  });
});

describe("raw startup under backpressure", () => {
  test("an oversized raw paint falls back to bounded replay and recovers from observer overflow", async () => {
    const world = await startedWorld();
    const { seat, process } = await liveSeat(world, "agent-1");
    const dense = { cols: 200, rows: 100 };
    expect(world.features.seats.resize(seat, dense).ok).toBe(true);
    world.features.engines.styleAlternateCells();
    await printed(process, "x".repeat(dense.cols * dense.rows));
    emitLines(process, OVERFLOWING_OUTPUTS);
    await settled();
    const peer = await hostPeer(world);
    stallTransport(peer, REPLAY_STALLED_WRITES);
    peer.verb("attach", { seat, inputModes: true });
    await settled();
    expect(peer.connection.transport.isDestroyed).toBe(false);
    drainTransport(peer);
    await untilUnread(peer, 2);
    const messages = peer.messages();
    expect(messages).toHaveLength(ACK_DIVERGENCE_AND_MODES);
    expect(attachAckOf(leadingResponse(messages, "the attach ack")).seat).toBe("agent-1");
    expect(outputChunk(onlyEvent(messages, 1))?.startsWith("\u0018")).toBe(true);
    // The seed turns off every mouse mode the seat never set, so the terminal reports nothing it did not ask for.
    expect(outputChunk(onlyEvent(messages, 1))).toContain("\u001b[?1002l");
    expect(onlyEvent(messages, 2)).toEqual({ kind: "diverged", seat: "agent-1" });
    await printed(process, "live again");
    expect(outputChunk(onlyEvent(peer.messages(), 0))).toBe("live again");
    await world.server.close();
  });
});

describe("overflow with a started frame", () => {
  test("a partially written frame finishes whole after observer overflow and drain", async () => {
    const world = await startedWorld();
    const { seat, process } = await liveSeat(world, "agent-1");
    const peer = await attachedPeer(world, seat);
    // The next write takes a prefix of the first output frame; the rest stays queued.
    peer.connection.transport.takeScript.push(FIRST_FRAME_PREFIX_BYTES);
    await printed(process, "first-frame-must-survive");
    // Pin the socket shut: every later write takes nothing, so the observer queue fills.
    stallTransport(peer, OVERFLOW_STALLED_WRITES);
    emitLines(process, OVERFLOWING_OUTPUTS);
    await settled();
    // Overflow drops queued output but never destroys the connection.
    expect(peer.connection.transport.isDestroyed).toBe(false);
    // Writable again: the started frame completes first, then the diverged notice.
    drainTransport(peer);
    await untilUnread(peer, 2);
    const messages = peer.messages();
    expect(messages).toHaveLength(2);
    expect(outputChunk(onlyEvent(messages, 0))).toBe("first-frame-must-survive");
    expect(onlyEvent(messages, 1)).toEqual({ kind: "diverged", seat: "agent-1" });
    // The drain ended the divergence: new output reaches the peer again.
    await printed(process, "after-the-drain");
    expect(outputChunk(onlyEvent(peer.messages(), 0))).toBe("after-the-drain");
    expect(await probeConnection(peer)).toEqual(ANSWERS_AS_HOST);
    await world.server.close();
  });
});
