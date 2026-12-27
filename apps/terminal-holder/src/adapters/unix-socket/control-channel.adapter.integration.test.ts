import { expect, test } from "bun:test";
import { encodeRawFrame, type RawFrame } from "@seatd/holder-protocol/holder-frames";
import { CONTROL_TAG, HOLDER_FRAME_KIND } from "@seatd/holder-protocol/holder-protocol";
import { CONTROL_TAG_BYTES } from "@seatd/host/control-channel";
import { createProcessFactsMemory } from "@seatd/host/process-facts.memory";
import type { ProcessFact, ProcessFacts } from "@seatd/host/process-facts.port";
import { type ProcessStart, parseProcessStart } from "@seatd/host/process-start";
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

function observed(start: string, task = pid): SocketPeer {
  return { kind: "numeric", pid: task, observedStart: startOf(start) };
}

const sign = `
    import { sequence } from "@seatd/host/control-channel";
    const { token, challenge, bytes, task } = JSON.parse(await Bun.stdin.text());
    const signer = sequence(token, { challenge: Uint8Array.from(challenge), pid: task ?? process.pid });
    const frame = Uint8Array.from(bytes);
    await Bun.stdout.write(signer.tag(frame));
    await Bun.stdout.write(signer.tag(frame));
  `;

test("without a pidfd the bound proof must cover the live task, not just the PID", async () => {
  const signer = Bun.spawn([process.execPath, "-e", sign], {
    cwd: import.meta.dir,
    stdin: "pipe",
    stdout: "pipe",
  });
  let peer = observed("10", signer.pid);
  const channel = controlChannel(1, {
    token,
    inspect: () => peer,
    facts: createProcessFactsMemory(),
    liveStarts: () => new Map(),
  });
  const challenge = channel.challenge(hello);
  const encoded = encodeRawFrame(hello);
  if (!encoded.ok) {
    throw new Error("hello too large");
  }
  signer.stdin.write(JSON.stringify({ token, challenge: [...challenge], bytes: [...encoded.value] }));
  await signer.stdin.end();
  const proofs = await new Response(signer.stdout).bytes();
  expect(await signer.exited).toBe(0);
  const first = proofs.slice(0, CONTROL_TAG_BYTES);
  expect(channel.check({ kind: CONTROL_TAG, payload: first })).toBe("confirmed");
  peer = observed("11", signer.pid);
  expect(channel.check({ kind: CONTROL_TAG, payload: proofs.slice(CONTROL_TAG_BYTES) })).toBe("pending");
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
  const challenge = channel.challenge(hello);
  const encoded = encodeRawFrame(hello);
  if (!encoded.ok) {
    throw new Error("hello too large");
  }
  const signer = Bun.spawnSync([process.execPath, "-e", sign], {
    cwd: import.meta.dir,
    stdin: new TextEncoder().encode(
      JSON.stringify({ token, challenge: [...challenge], bytes: [...encoded.value], task: pid }),
    ),
  });
  if (signer.exitCode !== 0) {
    throw new Error(signer.stderr.toString());
  }
  return channel.check({ kind: CONTROL_TAG, payload: signer.stdout.slice(0, CONTROL_TAG_BYTES) });
}

test("a valid proof cannot promote a held process or its descendants on another terminal", () => {
  const facts = createProcessFactsMemory();
  const leaderPid = 50;
  const parentPid = 51;
  const otherPid = 80;
  const heldTerminal = 7;
  const leader = { ...processOf(leaderPid, 1), terminal: heldTerminal };
  const caller = processOf(pid, parentPid);
  facts.put(processOf(1, 0));
  facts.put(leader);
  facts.put(processOf(parentPid, leader.pid));
  facts.put(caller);
  const peer: SocketPeer = { kind: "live", identity: caller };
  const roots = new Map([[leader.pid, leader.start]]);
  expect(signedGreeting(facts, peer, new Map([[pid, caller.start]]))).toBe("invalid");
  expect(signedGreeting(facts, peer, roots)).toBe("invalid");
  expect(signedGreeting(facts, observed(caller.start), roots)).toBe("invalid");
  expect(signedGreeting(facts, peer, new Map([[leader.pid, undefined]]))).toBe("invalid");

  // Another holder's children and another life of a recorded pid are not this holder's children.
  expect(signedGreeting(facts, peer, new Map([[otherPid, startOf("40")]]))).toBe("confirmed");
  facts.put({ ...leader, start: startOf("49") });
  expect(signedGreeting(facts, peer, roots)).toBe("confirmed");
  facts.remove(parentPid);
  expect(signedGreeting(facts, peer, roots)).toBe("invalid");
});
