import { describe, expect, test } from "bun:test";
import { signalNumbersOf } from "./signal-numbers.ts";

/*
 * Each platform's signal numbers (.dev/plans/macos-support, milestone 07): the launcher exits with 128 and the number
 * of the signal that ended its program, as a shell does, so the number must be the host's own. The two tables differ
 * past the first few, and every row here is one a program can meet on one platform and not the other.
 */

/** Signals POSIX fixes the number of, the same on every platform seatd runs on. */
const POSIX_FIXED: readonly { readonly name: string; readonly number: number }[] = [
  { name: "SIGHUP", number: 1 },
  { name: "SIGINT", number: 2 },
  { name: "SIGQUIT", number: 3 },
  { name: "SIGABRT", number: 6 },
  { name: "SIGKILL", number: 9 },
  { name: "SIGALRM", number: 14 },
  { name: "SIGTERM", number: 15 },
];

/** Where Linux (signal(7), x86-64 and arm64) and macOS (sys/signal.h) give one name different numbers. */
const DIFFERING: readonly { readonly name: string; readonly linux: number; readonly darwin: number }[] = [
  { name: "SIGBUS", linux: 7, darwin: 10 },
  { name: "SIGUSR1", linux: 10, darwin: 30 },
  { name: "SIGUSR2", linux: 12, darwin: 31 },
  { name: "SIGCHLD", linux: 17, darwin: 20 },
  { name: "SIGSTOP", linux: 19, darwin: 17 },
  { name: "SIGSYS", linux: 31, darwin: 12 },
  { name: "SIGIO", linux: 29, darwin: 23 },
];

describe("the signal numbers of a platform", () => {
  test.each(POSIX_FIXED)("$name is $number on Linux and on macOS", ({ name, number }) => {
    expect(signalNumbersOf("linux").get(name)).toBe(number);
    expect(signalNumbersOf("darwin").get(name)).toBe(number);
  });

  test.each(DIFFERING)("$name is $linux on Linux and $darwin on macOS", ({ name, linux, darwin }) => {
    expect(signalNumbersOf("linux").get(name)).toBe(linux);
    expect(signalNumbersOf("darwin").get(name)).toBe(darwin);
  });

  test("names only one platform has are in that platform's table alone", () => {
    expect(signalNumbersOf("linux").has("SIGPWR")).toBe(true);
    expect(signalNumbersOf("darwin").has("SIGPWR")).toBe(false);
    expect(signalNumbersOf("darwin").has("SIGINFO")).toBe(true);
    expect(signalNumbersOf("linux").has("SIGINFO")).toBe(false);
  });
});
