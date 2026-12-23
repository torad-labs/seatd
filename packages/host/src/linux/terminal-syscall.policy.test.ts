import { expect, test } from "bun:test";
import { inputInterest, interestedFd } from "./terminal-syscall.policy.ts";

const FD_SET_BYTES = 8;
const BYTE_VALUES = 256;
const SELECT_INPUT = "270 0x1 0x1000 0x0 0x0 0x0 0x2000 0x3000 0x4000";
const CHANNEL = "poll_schedule_timeout.constprop.0";

test("only an exclusive indefinite wait on fd 0 with a native select wait channel proves readiness", () => {
  const selected = inputInterest(SELECT_INPUT, { channel: CHANNEL, arch: "x64" });
  expect(selected).toBeDefined();
  if (selected === undefined) {
    throw new Error("No native select interest");
  }
  const memory = new Uint8Array(FD_SET_BYTES);
  // nfds is one. Neither a higher descriptor alone nor a mixture with fd 0 proves a wait.
  const accepted: [number, number][] = [];
  for (let bits = 0; bits < BYTE_VALUES; bits += 1) {
    memory[0] = bits;
    const fd = interestedFd(selected, memory);
    if (fd !== undefined) {
      accepted.push([bits, fd]);
    }
  }
  expect(accepted).toEqual([[1, 0]]);
  expect(
    inputInterest(SELECT_INPUT, { channel: "seccomp_do_user_notification", arch: "x64" }),
  ).toBeUndefined();
  expect(inputInterest(SELECT_INPUT, { channel: "0", arch: "x64" })).toBeUndefined();
  expect(inputInterest(SELECT_INPUT, { channel: CHANNEL, arch: "ia32" })).toBeUndefined();
  expect(
    inputInterest("270 0x1 0x1000 0x2000 0x0 0x0 0x2000 0x3000 0x4000", { channel: CHANNEL, arch: "x64" }),
  ).toBeUndefined();
  expect(
    inputInterest("270 0x1 0x1000 0x0 0x0 0x2000 0x2000 0x3000 0x4000", { channel: CHANNEL, arch: "x64" }),
  ).toBeUndefined();
});
