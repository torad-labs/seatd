import { encodeRawFrame, type RawFrame } from "@seatd/holder-protocol/holder-frames";
import { CONTROL_TAG, HOLDER_FRAME_KIND } from "@seatd/holder-protocol/holder-protocol";
import { CONTROL_TAG_BYTES, sequence } from "@seatd/host/control-channel";
import type { ProcessFacts, ProcessIdentity } from "@seatd/host/process-facts.port";
import type { ProcessStart } from "@seatd/host/process-start";
import type { InspectPeer, SocketPeer } from "@seatd/host/socket-peer.port";
import type { Transport } from "#server/socket-listener.port.ts";

interface ControllerOptions {
  readonly inspect: InspectPeer;
  readonly facts: ProcessFacts;
  liveStarts(): ReadonlyMap<number, ProcessStart | undefined>;
  readonly token: string;
}

function connectorPid(peer: SocketPeer): number {
  if (peer.kind === "live") {
    return peer.identity.pid;
  }
  if (peer.kind === "numeric") {
    return peer.pid;
  }
  return -1;
}

function alive(fd: number, inspect: InspectPeer, original: SocketPeer): boolean {
  // Without a pidfd, only the holder-specific challenge can bind a live controller.
  // Its proof names the sender's own PID, and the task must span the challenge.
  if (original.kind === "numeric" && original.observedStart !== undefined) {
    const current = inspect(fd, original);
    return (
      current.kind === "numeric" &&
      current.pid === original.pid &&
      current.observedStart === original.observedStart
    );
  }
  if (original.kind !== "live") {
    return false;
  }
  const now = inspect(fd, original);
  return (
    now.kind === "live" &&
    now.identity.pid === original.identity.pid &&
    now.identity.start === original.identity.start &&
    now.version === original.version
  );
}
function connectorStart(peer: SocketPeer): ProcessStart | undefined {
  if (peer.kind === "live") {
    return peer.identity.start;
  }
  if (peer.kind === "numeric") {
    return peer.observedStart;
  }
  return undefined;
}

// Bound the synchronous walk even if the process tree changes under us.
const MAX_ANCESTORS = 256;

function outsideTerminals(peer: SocketPeer, { facts, liveStarts }: ControllerOptions): boolean {
  const roots = liveStarts();
  if (roots.size === 0) {
    return true;
  }
  const start = connectorStart(peer);
  const chain: ProcessIdentity[] = [];
  let pid = connectorPid(peer);
  while (pid !== 0) {
    const read = facts.identity(pid);
    if (read.kind !== "known" || chain.length >= MAX_ANCESTORS) {
      return false;
    }
    const identity = read.value;
    if (chain.length === 0 && identity.start !== start) {
      return false;
    }
    const held = roots.get(pid);
    if (roots.has(pid) && (held === undefined || held === identity.start)) {
      return false;
    }
    chain.push(identity);
    pid = identity.parent;
  }
  // Check back down to the connector: a replaced parent must not break a held chain.
  return chain.toReversed().every((identity) => {
    const now = facts.identity(identity.pid);
    return (
      now.kind === "known" && now.value.start === identity.start && now.value.parent === identity.parent
    );
  });
}

function controlChannel(fd: number, options: ControllerOptions): NonNullable<Transport["control"]> {
  const { inspect, token } = options;
  const original = inspect(fd);
  const nonce = crypto.getRandomValues(new Uint8Array(CONTROL_TAG_BYTES));
  const channel = sequence(token, { challenge: nonce, pid: connectorPid(original) });
  let greeting: Uint8Array | undefined;
  let tag: Uint8Array | undefined;
  function verify(frame: RawFrame, proof: Uint8Array): "accepted" | "invalid" {
    const encoded = encodeRawFrame(frame);
    if (!(encoded.ok && channel.accepts(encoded.value, proof))) {
      return "invalid";
    }
    if (frame.kind !== HOLDER_FRAME_KIND.write && !alive(fd, inspect, original)) {
      return "invalid";
    }
    return "accepted";
  }
  return {
    challenge(hello: RawFrame): Uint8Array {
      const encoded = encodeRawFrame(hello);
      if (!encoded.ok) {
        throw new Error("oversized holder greeting");
      }
      greeting = encoded.value;
      return nonce;
    },
    check(frame: RawFrame): "accepted" | "pending" | "invalid" | "confirmed" {
      if (greeting !== undefined) {
        if (
          frame.kind !== CONTROL_TAG ||
          !channel.accepts(greeting, frame.payload) ||
          !outsideTerminals(original, options) ||
          !alive(fd, inspect, original)
        ) {
          return "invalid";
        }
        greeting = undefined;
        return "confirmed";
      }
      if (tag === undefined) {
        if (frame.kind !== CONTROL_TAG || frame.payload.length !== CONTROL_TAG_BYTES) {
          return "invalid";
        }
        tag = frame.payload;
        return "pending";
      }
      const proof = tag;
      tag = undefined;
      return verify(frame, proof);
    },
  };
}

export { type ControllerOptions, controlChannel };
