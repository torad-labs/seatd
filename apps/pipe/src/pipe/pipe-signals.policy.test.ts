import { describe, expect, test } from "bun:test";
import { signalNumbersOf } from "@seatd/host/signal-numbers";
import { signalExitOf, signalNumberOf } from "./pipe-signals.policy.ts";

/*
 * The exit seatd-pipe gives its caller for a program a signal ended (32-pipe-seats.md section 2): 128 and the
 * signal's own number on the host, as a shell gives it, from the host's table.
 */

/** What a shell reports for a program each signal ended, by the signal's name, on Linux and on macOS. */
const SHELL_EXITS: readonly { readonly signal: string; readonly linux: number; readonly darwin: number }[] = [
  { signal: "SIGHUP", linux: 129, darwin: 129 },
  { signal: "SIGABRT", linux: 134, darwin: 134 },
  { signal: "SIGBUS", linux: 135, darwin: 138 },
  { signal: "SIGKILL", linux: 137, darwin: 137 },
  { signal: "SIGUSR1", linux: 138, darwin: 158 },
  { signal: "SIGSEGV", linux: 139, darwin: 139 },
  { signal: "SIGTERM", linux: 143, darwin: 143 },
  { signal: "SIGSYS", linux: 159, darwin: 140 },
];
const SIGWINCH_NUMBER = 28;
/** macOS's SIGEMT, which Bun reports by its number, and a Linux real-time signal, which it reports so too. */
const BY_NUMBER: readonly { readonly reported: string; readonly exit: number }[] = [
  { reported: "7", exit: 135 },
  { reported: "34", exit: 162 },
];
const SIGKILL_EXIT = 137;

describe("a program a signal ended", () => {
  test.each(SHELL_EXITS)(
    "$signal exits with $linux on Linux and $darwin on macOS",
    ({ signal, linux, darwin }) => {
      expect(signalExitOf(signalNumbersOf("linux"), signal)).toBe(linux);
      expect(signalExitOf(signalNumbersOf("darwin"), signal)).toBe(darwin);
    },
  );

  test.each(BY_NUMBER)("a signal the runtime reports as $reported exits with $exit", ({ reported, exit }) => {
    expect(signalExitOf(signalNumbersOf("darwin"), reported)).toBe(exit);
  });

  test("a name no signal has exits as SIGKILL's", () => {
    expect(signalExitOf(signalNumbersOf("linux"), "SIGNOTONE")).toBe(SIGKILL_EXIT);
    expect(signalExitOf(signalNumbersOf("linux"), undefined)).toBe(SIGKILL_EXIT);
  });

  test("a signal is sent on by its own number on the host, and a name the host has no signal for by none", () => {
    expect(signalNumberOf(signalNumbersOf("darwin"), "SIGWINCH")).toBe(SIGWINCH_NUMBER);
    expect(signalNumberOf(signalNumbersOf("linux"), "SIGINFO")).toBeUndefined();
  });
});
