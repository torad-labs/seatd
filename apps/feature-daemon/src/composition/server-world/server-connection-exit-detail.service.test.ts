import { describe, expect, test } from "bun:test";
import { FrameDecoder } from "@seatd/protocol/frame-codec";
import type { SeatName } from "#kernel/seat-name.ts";
import {
  ANSWERS_AS_HOST,
  errorOf,
  eventsRead,
  okResult,
  onlyResponse,
  type Peer,
  probeConnection,
  settled,
  subscribeAckOf,
  untilUnread,
} from "./_connection-peer.ts";
import { attachedPeer, hostPeer, liveSeat, printed, seatNamed, startedWorld } from "./_connection-world.ts";

// A protocol 1 spawn is 262143 bytes at this label length, one short of the frame limit, so an exit
// carrying its label could not fit.
const FRAME_FILLING_LABEL_CHARS = 262_069;
// The exit code a raw attach's peer reads for the process that exited with it.
const EXIT_CODE = 3;

/** Each frame the daemon wrote to the peer since the last read, as the JSON text on the wire. */
function freshWireText(peer: Peer): readonly string[] {
  const frames = new FrameDecoder();
  const outcome = frames.push(peer.connection.transport.writtenBytes());
  const texts = outcome.frames.map((frame) => {
    if (frame.kind !== "payload") {
      throw new Error("the daemon wrote a malformed frame");
    }
    return JSON.stringify(frame.payload);
  });
  const fresh = texts.slice(peer.seenMessages);
  peer.seenMessages = texts.length;
  return fresh;
}

/** Subscribes the peer to the seat with exitDetail, and reads the ack. */
async function subscribedWithDetail(peer: Peer, seat: SeatName): Promise<void> {
  peer.verb("subscribe", { seat, exitDetail: true });
  await untilUnread(peer, 1);
  subscribeAckOf(onlyResponse(peer.messages()));
}

describe("a subscription with exitDetail (17-evaluation-layer.md section 4)", () => {
  test("a plain subscription's ack and exit stay the bytes protocol 1 wrote", async () => {
    const world = await startedWorld();
    const { seat, process } = await liveSeat(world, "agent-1", { episodeLabel: "ep-41" });
    const peer = await hostPeer(world);
    peer.verb("subscribe", { seat });
    await untilUnread(peer, 1);
    expect(freshWireText(peer)).toEqual(['{"ok":true,"result":{"subscribed":true,"seat":"agent-1"}}']);
    process.exit({ code: 0, signal: undefined });
    await untilUnread(peer, 1);
    expect(freshWireText(peer)).toEqual(['{"type":"event","event":"exit","seat":"agent-1"}']);
    await world.server.close();
  });

  test("a detailed subscription's ack and notifications are the plain ones, and its exit adds the end, the pid and the labels", async () => {
    const world = await startedWorld();
    const { seat, process } = await liveSeat(world, "agent-1", {
      episodeLabel: "ep-41",
      labels: { "policyLineage.modelId": "m-3" },
    });
    const peer = await hostPeer(world);
    peer.verb("subscribe", { seat, exitDetail: true });
    await untilUnread(peer, 1);
    expect(freshWireText(peer)).toEqual(['{"ok":true,"result":{"subscribed":true,"seat":"agent-1"}}']);
    await printed(process, "some output");
    expect(freshWireText(peer)).toEqual([
      '{"type":"event","event":"output","seat":"agent-1"}',
      '{"type":"event","event":"screen-hash-change","seat":"agent-1"}',
    ]);
    process.exit({ code: 0, signal: undefined });
    await untilUnread(peer, 1);
    expect(freshWireText(peer)).toEqual([
      `{"type":"event","event":"exit","seat":"agent-1","end":"natural","pid":${process.pid},` +
        '"labels":{"policyLineage.modelId":"m-3","episodeLabel":"ep-41"}}',
    ]);
    // An exit ends the stream: the next seat under the name prints, and the subscriber hears none of it.
    const next = await liveSeat(world, "agent-1");
    await printed(next.process, "after the end");
    expect(peer.unreadCount()).toBe(0);
    await world.server.close();
  });
});

describe("a subscription with exitDetail: how the episode ended", () => {
  test("the end is the stamp that won: a crash is signaled, a kill is killed, and an unlabeled spawn has {}", async () => {
    const world = await startedWorld();
    const crashed = await liveSeat(world, "agent-1");
    const killed = await liveSeat(world, "agent-2");
    const peer = await hostPeer(world);
    await subscribedWithDetail(peer, crashed.seat);
    await subscribedWithDetail(peer, killed.seat);
    crashed.process.exit({ code: undefined, signal: "SIGSEGV" });
    await untilUnread(peer, 1);
    expect(eventsRead(peer)).toEqual([
      { kind: "exit", seat: "agent-1", end: "signaled", pid: crashed.process.pid, labels: {} },
    ]);
    const killer = await hostPeer(world);
    killer.verb("kill", { seat: killed.seat });
    await untilUnread(killer, 1);
    expect(okResult(onlyResponse(killer.messages())).killed).toBe(true);
    await untilUnread(peer, 1);
    expect(eventsRead(peer)).toEqual([
      { kind: "exit", seat: "agent-2", end: "killed", pid: killed.process.pid, labels: {} },
    ]);
    await world.server.close();
  });

  test("after the seat exited, a detailed subscription is accepted and receives the retained exit right after its ack", async () => {
    const world = await startedWorld();
    const { seat, process } = await liveSeat(world, "agent-1", { episodeLabel: "ep-41" });
    process.exit({ code: 0, signal: undefined });
    await settled();
    const peer = await hostPeer(world);
    peer.verb("subscribe", { seat, exitDetail: true });
    await untilUnread(peer, 2);
    expect(freshWireText(peer)).toEqual([
      '{"ok":true,"result":{"subscribed":true,"seat":"agent-1"}}',
      `{"type":"event","event":"exit","seat":"agent-1","end":"natural","pid":${process.pid},` +
        '"labels":{"episodeLabel":"ep-41"}}',
    ]);
    // The retained exit ended the subscription it was delivered to, and the connection goes on.
    expect(await probeConnection(peer)).toEqual(ANSWERS_AS_HOST);
    await world.server.close();
  });
});

describe("a subscription with exitDetail: a label that fills its frame, and a seat that never ran", () => {
  test("a protocol 1 spawn whose episode label fills its frame is accepted, and its exit, live or retained, leaves the label out and names it", async () => {
    const world = await startedWorld();
    const peer = await hostPeer(world);
    peer.verb("spawn", {
      seat: "s",
      provider: "claude",
      episodeLabel: "a".repeat(FRAME_FILLING_LABEL_CHARS),
    });
    await untilUnread(peer, 1);
    expect(okResult(onlyResponse(peer.messages())).seat).toBe("s");
    peer.verb("subscribe", { seat: "s", exitDetail: true });
    await untilUnread(peer, 1);
    subscribeAckOf(onlyResponse(peer.messages()));
    const process = world.features.processOf(seatNamed("s"));
    process.exit({ code: 0, signal: undefined });
    await untilUnread(peer, 1);
    const exit = JSON.stringify({
      type: "event",
      event: "exit",
      seat: "s",
      end: "natural",
      pid: process.pid,
      labels: {},
      omittedLabels: ["episodeLabel"],
    });
    expect(freshWireText(peer)).toEqual([exit]);
    peer.verb("subscribe", { seat: "s", exitDetail: true });
    await untilUnread(peer, 2);
    expect(freshWireText(peer)).toEqual(['{"ok":true,"result":{"subscribed":true,"seat":"s"}}', exit]);
    expect(await probeConnection(peer)).toEqual(ANSWERS_AS_HOST);
    await world.server.close();
  });

  test("after the seat exited, a plain subscription is still UNKNOWN_SEAT, as is a detailed one to a seat that never ran", async () => {
    const world = await startedWorld();
    const { seat, process } = await liveSeat(world, "agent-1");
    process.exit({ code: 0, signal: undefined });
    await settled();
    const peer = await hostPeer(world);
    peer.verb("subscribe", { seat });
    await untilUnread(peer, 1);
    expect(errorOf(onlyResponse(peer.messages())).error).toBe("UNKNOWN_SEAT");
    peer.verb("subscribe", { seat: "ghost-9", exitDetail: true });
    await untilUnread(peer, 1);
    expect(errorOf(onlyResponse(peer.messages())).error).toBe("UNKNOWN_SEAT");
    expect(await probeConnection(peer)).toEqual(ANSWERS_AS_HOST);
    await world.server.close();
  });
});

describe("a subscription with exitDetail: a later generation, and a raw attach", () => {
  test("a spawn under the name forgets the retained exit, so a detailed subscription hears the new generation's exit only", async () => {
    const world = await startedWorld();
    const first = await liveSeat(world, "agent-1", { episodeLabel: "ep-41" });
    first.process.exit({ code: 0, signal: undefined });
    await settled();
    const second = await liveSeat(world, "agent-1", { episodeLabel: "ep-42" });
    const peer = await hostPeer(world);
    peer.verb("subscribe", { seat: "agent-1", exitDetail: true });
    await untilUnread(peer, 1);
    subscribeAckOf(onlyResponse(peer.messages()));
    await settled();
    expect(peer.unreadCount()).toBe(0);
    second.process.exit({ code: 0, signal: undefined });
    await untilUnread(peer, 1);
    expect(eventsRead(peer)).toEqual([
      {
        kind: "exit",
        seat: "agent-1",
        end: "natural",
        pid: second.process.pid,
        labels: { episodeLabel: "ep-42" },
      },
    ]);
    await world.server.close();
  });

  test("a raw attach's exit still carries the exit code and signal, never the detail", async () => {
    const world = await startedWorld();
    const { seat, process } = await liveSeat(world, "agent-1", { episodeLabel: "ep-41" });
    const peer = await attachedPeer(world, seat);
    process.exit({ code: EXIT_CODE, signal: undefined });
    await untilUnread(peer, 1);
    expect(freshWireText(peer)).toEqual([
      '{"type":"event","event":"exit","seat":"agent-1","exitCode":3,"signal":0}',
    ]);
    await world.server.close();
  });
});

describe("a raw attach's exit that carries no evidence", () => {
  test("a raw attach's exit that no one observed ends the stream without a code or a signal, never as a clean 0", async () => {
    const world = await startedWorld();
    const { seat, process } = await liveSeat(world, "agent-1");
    const peer = await attachedPeer(world, seat);
    process.exit({ code: undefined, signal: undefined });
    await untilUnread(peer, 1);
    expect(freshWireText(peer)).toEqual(['{"type":"event","event":"exit","seat":"agent-1"}']);
    // The stream is over: the next seat under the name prints, and this peer hears none of it.
    const next = await liveSeat(world, "agent-1");
    await printed(next.process, "after the end");
    expect(peer.unreadCount()).toBe(0);
    await world.server.close();
  });

  test("a raw attach's exit by a signal that has no number is no clean 0 either", async () => {
    const world = await startedWorld();
    const { seat, process } = await liveSeat(world, "agent-1");
    const peer = await attachedPeer(world, seat);
    process.exit({ code: undefined, signal: "SIGNOTREAL" });
    await untilUnread(peer, 1);
    expect(freshWireText(peer)).toEqual(['{"type":"event","event":"exit","seat":"agent-1"}']);
    await world.server.close();
  });

  test("a raw attach's clean exit, which the process did report, still says 0 and signal 0", async () => {
    const world = await startedWorld();
    const { seat, process } = await liveSeat(world, "agent-1");
    const peer = await attachedPeer(world, seat);
    process.exit({ code: 0, signal: undefined });
    await untilUnread(peer, 1);
    expect(freshWireText(peer)).toEqual([
      '{"type":"event","event":"exit","seat":"agent-1","exitCode":0,"signal":0}',
    ]);
    await world.server.close();
  });
});
