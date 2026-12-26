import { expect, test } from "bun:test";
import { encodeRawFrame, type RawFrame } from "@seatd/holder-protocol/holder-frames";
import { CONTROL_TAG, HOLDER_FRAME_KIND } from "@seatd/holder-protocol/holder-protocol";
import { sequence } from "@seatd/host/control-channel";
import { parseProcessStart } from "@seatd/host/process-start";
import type { SocketPeer } from "@seatd/host/socket-peer.port";
import { controlChannel } from "./control-channel.adapter.ts";

const token = "holder-fixture";
const pid = 212;
const hello: RawFrame = { kind: HOLDER_FRAME_KIND.hello, payload: new TextEncoder().encode("hello") };

function observed(start: string): SocketPeer {
  const value = parseProcessStart(start);
  if (value === undefined) {
    throw new Error("missing start");
  }
  return { kind: "numeric", pid, observedStart: value };
}

test("without a pidfd the bound proof must cover the live task, not just the PID", () => {
  let peer = observed("10");
  const channel = controlChannel(1, { token, inspect: () => peer });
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
