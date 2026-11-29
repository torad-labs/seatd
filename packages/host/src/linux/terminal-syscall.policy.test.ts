import { expect, test } from "bun:test";
import { inputInterest, interestedFd } from "./terminal-syscall.policy.ts";

const FD_SET_BYTES = 8;
const MIXED_BITS = 3;
const SELECT_INPUT = "270 0x1 0x1000 0x0 0x0 0x0 0x2000 0x3000 0x4000";
const CHANNEL = "poll_schedule_timeout.constprop.0";

test("exclusive indefinite native input interests require a kernel wait channel", () => {
  const selected = inputInterest(SELECT_INPUT, { channel: CHANNEL, arch: "x64" });
  expect(selected).toBeDefined();
  if (selected === undefined) {
    throw new Error("No native select interest");
  }
  const memory = new Uint8Array(FD_SET_BYTES);
  memory[0] = 1;
  expect(interestedFd(selected, memory)).toBe(0);
  expect(
    inputInterest(SELECT_INPUT, { channel: "seccomp_do_user_notification", arch: "x64" }),
  ).toBeUndefined();
  expect(inputInterest(SELECT_INPUT, { channel: "0", arch: "x64" })).toBeUndefined();
  expect(inputInterest(SELECT_INPUT, { channel: CHANNEL, arch: "ia32" })).toBeUndefined();
});

test("ignored fd-set padding, mixed interests and finite timeouts cannot establish input readiness", () => {
  const selected = inputInterest(SELECT_INPUT, { channel: CHANNEL, arch: "x64" });
  if (selected === undefined) {
    throw new Error("No native select interest");
  }
  const memory = new Uint8Array(FD_SET_BYTES);
  memory[0] = 2;
  expect(interestedFd(selected, memory)).toBeUndefined();
  memory[0] = MIXED_BITS;
  expect(interestedFd(selected, memory)).toBeUndefined();
  expect(
    inputInterest("270 0x1 0x1000 0x2000 0x0 0x0 0x2000 0x3000 0x4000", { channel: CHANNEL, arch: "x64" }),
  ).toBeUndefined();
  expect(
    inputInterest("270 0x1 0x1000 0x0 0x0 0x2000 0x2000 0x3000 0x4000", { channel: CHANNEL, arch: "x64" }),
  ).toBeUndefined();
});
