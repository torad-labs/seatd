import { expect, test } from "bun:test";
import { afterSignal } from "./acp-command-signal.policy.ts";

/*
 * What a stop makes of the system's answer to its signal (read once, in @seatd/host's kill-answers.ts). A signal the
 * system refused, or one the host would not say anything of, is never a stop: the command is said to be no longer
 * running only when the system knows no such group, and otherwise the group is read again.
 * A refusal leaves no record that the launch was signalled, so a later stop may still signal it.
 */

test("only delivery commits a stop, and only a gone group needs no further check", () => {
  expect(afterSignal("sent")).toEqual({ mark: "sent", answer: "joined" });
  expect(afterSignal("gone")).toEqual({ mark: "forget", answer: "none" });
  for (const delivery of ["refused", "unknown"] as const) {
    expect(afterSignal(delivery), delivery).toEqual({ mark: "forget", answer: "unsignalled" });
  }
});
