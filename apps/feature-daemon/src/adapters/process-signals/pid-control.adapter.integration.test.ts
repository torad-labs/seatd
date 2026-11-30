import { describe, expect, test } from "bun:test";
import { isPidAlive } from "./pid-control.adapter.ts";

/*
 * Whether the terminal holder's process still lives, as the held terminals ask it before ending every seat past the
 * reconnect window: only a pid that names one live process is alive, so a number that cannot name one never keeps
 * dead-holder cleanup from running.
 */

/** The first pid past what a POSIX `pid_t` holds. */
const PAST_LARGEST_PID = 2_147_483_648;
/** The init process, which another user may not signal: `EPERM` still proves it lives. */
const INIT_PID = 1;
/** Signal 0 to the pid 0 reaches this process's group, and to -1 every process this user may signal. */
const NOT_ONE_PROCESS: readonly number[] = [0, -1, Number.NaN, INIT_PID / 2, PAST_LARGEST_PID];

describe("whether a pid names a live process", () => {
  test("this process, and one this user may not signal, are alive", () => {
    expect(isPidAlive(process.pid)).toBe(true);
    expect(isPidAlive(INIT_PID)).toBe(true);
  });

  test("a process that ended and was reaped is dead", async () => {
    const child = Bun.spawn(["true"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    await child.exited;
    expect(isPidAlive(child.pid)).toBe(false);
  });

  test("a number that names no single process is never alive, though signal 0 to it would reach a group", () => {
    for (const pid of [...NOT_ONE_PROCESS, -process.pid]) {
      expect(isPidAlive(pid)).toBe(false);
    }
  });
});
