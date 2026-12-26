import { encodeRawFrame, type RawFrame } from "@seatd/holder-protocol/holder-frames";
import { CONTROL_TAG, HOLDER_FRAME_KIND } from "@seatd/holder-protocol/holder-protocol";
import { CONTROL_TAG_BYTES, sequence } from "@seatd/host/control-channel";
import type { InspectPeer, SocketPeer } from "@seatd/host/socket-peer.port";
import type { Transport } from "#server/socket-listener.port.ts";

interface ControllerOptions {
  readonly inspect: InspectPeer;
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
function controlChannel(
  fd: number,
  { inspect, token }: ControllerOptions,
): NonNullable<Transport["control"]> {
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
