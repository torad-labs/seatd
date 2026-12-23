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
  test.each(["linux", "darwin"] as const)(
    "%s forwards and reports every signal by its host number",
    (host) => {
      const signals = signalNumbersOf(host);
      for (const [name, number] of signals) {
        expect(signalNumberOf(signals, name), name).toBe(number);
        expect(signalExitOf(signals, name), name).toBe(SIGNAL_EXIT_BASE + number);
      }
    },
  );

  test("bare one- to three-digit signal numbers map to their numeric exit regardless of host names", () => {
    const signals = signalNumbersOf("darwin");
    const numbers = Array.from({ length: MAX_REPORTED }, (_, at) => at + 1);
    expect(numbers.map((number) => signalExitOf(signals, String(number)))).toEqual(
      numbers.map((number) => SIGNAL_EXIT_BASE + number),
    );
    expect(signalExitOf(signals, "07")).toBe(SIGKILL_EXIT);
    expect(signalExitOf(signals, "0")).toBe(SIGKILL_EXIT);
    expect(signalExitOf(signals, String(MAX_REPORTED + 1))).toBe(SIGKILL_EXIT);
  });

  test("a name no signal has exits as SIGKILL's", () => {
    expect(signalNumberOf(signalNumbersOf("linux"), "SIGINFO")).toBeUndefined();
    expect(signalExitOf(signalNumbersOf("linux"), "SIGNOTONE")).toBe(SIGKILL_EXIT);
    expect(signalExitOf(signalNumbersOf("linux"), undefined)).toBe(SIGKILL_EXIT);
  });
});
