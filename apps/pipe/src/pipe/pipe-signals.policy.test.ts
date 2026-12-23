import { describe, expect, test } from "bun:test";
import { signalNumbersOf } from "@seatd/host/signal-numbers";
import { signalExitOf, signalNumberOf } from "./pipe-signals.policy.ts";

/*
 * The exit seatd-pipe gives its caller for a program a signal ended (32-pipe-seats.md section 2): 128 and the
 * signal's own number on the host, as a shell gives it, from the host's table.
 */

/** macOS's SIGEMT, which Bun reports by its number, and a Linux real-time signal, which it reports so too. */
const MAX_REPORTED = 999;
const SIGKILL_EXIT = 137;
const SIGNAL_EXIT_BASE = 128;

describe("a program a signal ended", () => {
  test("names follow the host table, while numeric exits are identical across hosts", () => {
    const numbers = Array.from({ length: MAX_REPORTED }, (_, at) => at + 1);
    const exits = numbers.map((number) => SIGNAL_EXIT_BASE + number);
    for (const host of ["linux", "darwin"] as const) {
      const signals = signalNumbersOf(host);
      for (const [name, number] of signals) {
        expect(signalNumberOf(signals, name), name).toBe(number);
        expect(signalExitOf(signals, name), name).toBe(SIGNAL_EXIT_BASE + number);
      }
      expect(
        numbers.map((number) => signalExitOf(signals, String(number))),
        host,
      ).toEqual(exits);
    }
  });

  test("unrecognized names and out-of-range numbers fall back to SIGKILL", () => {
    const linux = signalNumbersOf("linux");
    expect(signalNumberOf(linux, "SIGINFO")).toBeUndefined();
    const invalid = ["07", "0", String(MAX_REPORTED + 1), "SIGNOTONE", undefined];
    for (const host of ["linux", "darwin"] as const) {
      const signals = signalNumbersOf(host);
      expect(invalid.map((name) => signalExitOf(signals, name))).toEqual(invalid.map(() => SIGKILL_EXIT));
    }
  });
});
