import { describe, expect, test } from "bun:test";
import { FrameDecoder } from "@seatd/protocol/frame-codec";
import { seatNamed } from "#kernel/_seat-names.ts";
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
import { attachedPeer, hostPeer, liveSeat, printed, startedWorld } from "./_connection-world.ts";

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

describe("a subscription with exitDetail", () => {
  test("only a subscriber opting into exitDetail receives metadata at the end of a shared stream", async () => {
    const world = await startedWorld();
    const { seat, process } = await liveSeat(world, "agent-1", {
      episodeLabel: "ep-41",
      labels: { "policyLineage.modelId": "m-3" },
    });
    const plain = await hostPeer(world);
    plain.verb("subscribe", { seat });
    await untilUnread(plain, 1);
    expect(freshWireText(plain)).toEqual(['{"ok":true,"result":{"subscribed":true,"seat":"agent-1"}}']);
    const peer = await hostPeer(world);
    peer.verb("subscribe", { seat, exitDetail: true });
    await untilUnread(peer, 1);
    expect(freshWireText(peer)).toEqual(['{"ok":true,"result":{"subscribed":true,"seat":"agent-1"}}']);
    await printed(process, "some output");
    const notifications = [
      '{"type":"event","event":"output","seat":"agent-1"}',
      '{"type":"event","event":"screen-hash-change","seat":"agent-1"}',
    ];
    expect(freshWireText(peer)).toEqual(notifications);
    expect(freshWireText(plain)).toEqual(notifications);
    process.exit({ code: 0, signal: undefined });
    await untilUnread(peer, 1);
    await untilUnread(plain, 1);
    expect(freshWireText(plain)).toEqual(['{"type":"event","event":"exit","seat":"agent-1"}']);
    expect(freshWireText(peer)).toEqual([
      `{"type":"event","event":"exit","seat":"agent-1","end":"natural","pid":${process.pid},` +
        '"labels":{"policyLineage.modelId":"m-3","episodeLabel":"ep-41"}}',
    ]);
    // An exit ends the stream: the next seat under the name prints, and the subscriber hears none of it.
    const next = await liveSeat(world, "agent-1");
    await printed(next.process, "after the end");
    expect(peer.unreadCount()).toBe(0);
    expect(plain.unreadCount()).toBe(0);
    await world.server.close();
  });
});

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

test("detailed replays follow the ack only for a known exit and stop once the name is reused", async () => {
  const world = await startedWorld();
  const { seat, process } = await liveSeat(world, "agent-1", { episodeLabel: "ep-41" });
  process.exit({ code: 0, signal: undefined });
  await settled();
  const peer = await hostPeer(world);
  for (const args of [{ seat }, { seat: "ghost-9" }, { seat: "ghost-9", exitDetail: true }]) {
    peer.verb("subscribe", args);
    await untilUnread(peer, 1);
    const label = JSON.stringify(args);
    expect(errorOf(onlyResponse(peer.messages())).error, label).toBe("UNKNOWN_SEAT");
    expect(await probeConnection(peer), label).toEqual(ANSWERS_AS_HOST);
  }
  peer.verb("subscribe", { seat, exitDetail: true });
  await untilUnread(peer, 2);
  expect(freshWireText(peer)).toEqual([
    '{"ok":true,"result":{"subscribed":true,"seat":"agent-1"}}',
    `{"type":"event","event":"exit","seat":"agent-1","end":"natural","pid":${process.pid},` +
      '"labels":{"episodeLabel":"ep-41"}}',
  ]);
  // The retained exit ended the subscription it was delivered to, and the connection goes on.
  expect(await probeConnection(peer)).toEqual(ANSWERS_AS_HOST);
  const second = await liveSeat(world, "agent-1", { episodeLabel: "ep-42" });
  await subscribedWithDetail(peer, seat);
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

describe("a subscription with exitDetail: a label that fills its frame", () => {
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
});

test("a raw attachment reports only observed exit evidence and never follows a replacement", async () => {
  const world = await startedWorld();
  const ended: Peer[] = [];
  for (const [label, exit, wire] of [
    [
      "unobserved",
      { code: undefined, signal: undefined },
      '{"type":"event","event":"exit","seat":"agent-1"}',
    ],
    [
      "clean zero",
      { code: 0, signal: undefined },
      '{"type":"event","event":"exit","seat":"agent-1","exitCode":0,"signal":0}',
    ],
    [
      "unmapped signal",
      { code: undefined, signal: "SIGNOTREAL" },
      '{"type":"event","event":"exit","seat":"agent-1"}',
    ],
    [
      "nonzero",
      { code: EXIT_CODE, signal: undefined },
      '{"type":"event","event":"exit","seat":"agent-1","exitCode":3,"signal":0}',
    ],
  ] as const) {
    const { seat, process } = await liveSeat(world, "agent-1", { episodeLabel: "ep-41" });
    await printed(process, "after the end");
    const peer = await attachedPeer(world, seat);
    process.exit(exit);
    await untilUnread(peer, 1);
    expect(freshWireText(peer), label).toEqual([wire]);
    for (const old of ended) {
      expect(old.unreadCount(), label).toBe(0);
    }
    ended.push(peer);
  }
  await world.server.close();
});
