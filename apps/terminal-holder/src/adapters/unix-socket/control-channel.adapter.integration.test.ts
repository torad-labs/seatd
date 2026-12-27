import { expect, test } from "bun:test";
import { encodeRawFrame, type RawFrame } from "@seatd/holder-protocol/holder-frames";
import { CONTROL_TAG, HOLDER_FRAME_KIND } from "@seatd/holder-protocol/holder-protocol";
import { sequence } from "@seatd/host/control-channel";
import { createProcessFactsMemory } from "@seatd/host/process-facts.memory";
import type { ProcessFact, ProcessFacts } from "@seatd/host/process-facts.port";
import { parseProcessStart, type ProcessStart } from "@seatd/host/process-start";
import type { SocketPeer } from "@seatd/host/socket-peer.port";
import { controlChannel } from "./control-channel.adapter.ts";

const token = "holder-fixture";
const pid = 212;
const hello: RawFrame = { kind: HOLDER_FRAME_KIND.hello, payload: new TextEncoder().encode("hello") };

function startOf(start: string): ProcessStart {
  const value = parseProcessStart(start);
  if (value === undefined) {
    throw new Error("missing start");
  }
  return value;
}

function observed(start: string): SocketPeer {
  return { kind: "numeric", pid, observedStart: startOf(start) };
}

test("without a pidfd the bound proof must cover the live task, not just the PID", () => {
  let peer = observed("10");
  const channel = controlChannel(1, {
    token,
    inspect: () => peer,
    facts: createProcessFactsMemory(),
    liveStarts: () => new Map(),
  });
  const challenge = channel.challenge(hello);
  const signed = sequence(token, { challenge, pid });
  const encoded = encodeRawFrame(hello);
  if (!encoded.ok) {
    throw new Error("hello too large");
  }
  expect(channel.check({ kind: CONTROL_TAG, payload: signed.tag(encoded.value) })).toBe("confirmed");
  peer = observed("11");
  expect(channel.check({ kind: CONTROL_TAG, payload: signed.tag(encoded.value) })).toBe("pending");
  expect(channel.check(hello)).toBe("invalid");
});

function processOf(id: number, parent: number): ProcessFact {
  return {
    pid: id,
    parent,
    start: startOf(String(id)),
    terminal: 0,
    group: id,
    foregroundGroup: 0,
    isSessionLeader: false,
    run: "running",
    cpuTicks: 0,
    command: "controller",
  };
}

function signedGreeting(
  facts: ProcessFacts,
  peer: SocketPeer,
  roots: ReadonlyMap<number, ProcessStart | undefined>,
): string {
  const channel = controlChannel(1, { token, inspect: () => peer, facts, liveStarts: () => roots });
  const signed = sequence(token, { challenge: channel.challenge(hello), pid });
  const encoded = encodeRawFrame(hello);
  if (!encoded.ok) {
    throw new Error("hello too large");
  }
  return channel.check({ kind: CONTROL_TAG, payload: signed.tag(encoded.value) });
}

test("a valid proof cannot promote a held process or its descendants on another terminal", () => {
  const facts = createProcessFactsMemory();
  const leader = { ...processOf(50, 1), terminal: 7 };
  const caller = processOf(pid, 51);
  facts.put(processOf(1, 0));
  facts.put(leader);
  facts.put(processOf(51, leader.pid));
  facts.put(caller);
  const peer: SocketPeer = { kind: "live", identity: caller };
  const roots = new Map([[leader.pid, leader.start]]);
  expect(signedGreeting(facts, peer, new Map([[pid, caller.start]]))).toBe("invalid");
  expect(signedGreeting(facts, peer, roots)).toBe("invalid");
  expect(signedGreeting(facts, observed(caller.start), roots)).toBe("invalid");
  expect(signedGreeting(facts, peer, new Map([[leader.pid, undefined]]))).toBe("invalid");

  // Another holder's children and another life of a recorded pid are not this holder's children.
  expect(signedGreeting(facts, peer, new Map([[80, startOf("40")]]))).toBe("confirmed");
  facts.put({ ...leader, start: startOf("49") });
  expect(signedGreeting(facts, peer, roots)).toBe("confirmed");
  facts.remove(51);
  expect(signedGreeting(facts, peer, roots)).toBe("invalid");
});
