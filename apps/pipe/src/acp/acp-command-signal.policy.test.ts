import { expect, test } from "bun:test";
import { afterSignal, deliveryOfFailure } from "./acp-command-signal.policy.ts";

/*
 * What a stop makes of the system's answer to its signal. A signal the system refused is never a stop: the command
 * is said to be no longer running only when the system knows no such group, and otherwise the group is read again.
 * A refusal leaves no record that the launch was signalled, so a later stop may still signal it.
 */

test.each([
  { code: "ESRCH", delivery: "gone" },
  { code: "EPERM", delivery: "refused" },
  { code: "EINVAL", delivery: undefined },
  { code: "EIO", delivery: undefined },
  { code: undefined, delivery: undefined },
] as const)("a signal that failed with $code is read as $delivery", ({ code, delivery }) => {
  expect(deliveryOfFailure(code)).toBe(delivery);
});

test.each([
  { delivery: "sent", mark: "sent", answer: "joined" },
  { delivery: "gone", mark: "forget", answer: "none" },
  { delivery: "refused", mark: "forget", answer: "unsignalled" },
] as const)(
  "after a signal that was $delivery the stop's record is $mark and its answer is $answer",
  ({ delivery, mark, answer }) => {
    expect(afterSignal(delivery)).toEqual({ mark, answer });
  },
);

test("only a signal the system took is recorded as sent or answered as a stop under way", () => {
  for (const delivery of ["gone", "refused"] as const) {
    const next = afterSignal(delivery);
    expect(next.mark).toBe("forget");
    expect(next.answer).not.toBe("joined");
  }
});
