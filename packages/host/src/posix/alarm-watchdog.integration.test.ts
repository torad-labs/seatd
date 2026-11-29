import { describe, expect, test } from "bun:test";
import { ofThisPlatform } from "../_platform-tests.ts";

/*
 * The alarm watchdog against the kernel, on macOS, where it is the daemon's watchdog under launchd, and on Linux,
 * whose alarm(2) is the same call, which gives the test a second kernel. The alarm is the process's, so every case
 * runs in a child process of its own (_alarm-child.ts), and the test reads how the child ended.
 */

const CHILD = `${import.meta.dir}/_alarm-child.ts`;
const PLATFORM = ofThisPlatform({ linux: "linux", darwin: "darwin" });
const TWO_SECONDS_MS = 2000;
const ONE_SECOND_MS = 1000;
/** The longest a held process may take to die past a 2 s limit (milestone 12's acceptance: under 3 s). */
const DEAD_BY_MS = 3000;
/** Long enough past every limit here that a process still holding would be seen holding. */
const HOLD_LONG_MS = 20_000;
/** How long a process outlives its limit in the cases where it must. */
const OUTLIVE_MS = 2500;
const BEAT_FOR_MS = 4000;
const CHILD_SLEEP_MS = 3000;

/** How a child ended: its exit code or signal, how long after it armed, and the lines it said after arming. */
interface Ended {
  readonly code: number | null;
  readonly signal: string | null;
  readonly armedForMs: number;
  readonly said: readonly Record<string, unknown>[];
}

/** A signal's name as Bun reports it, which its types also allow as a number. */
function signalNameOf(signal: number | string | null): string | null {
  if (signal === null) {
    return null;
  }
  return String(signal);
}

async function run(
  scenario: string,
  times: { readonly limitMs: number; readonly holdMs: number },
): Promise<Ended> {
  const child = Bun.spawn(
    [process.execPath, CHILD, PLATFORM, scenario, String(times.limitMs), String(times.holdMs)],
    { stdin: "ignore", stdout: "pipe", stderr: "inherit" },
  );
  const [output] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  const endedAt = Date.now();
  const lines: Record<string, unknown>[] = output
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line));
  const armedAt = Number(lines[0]?.at ?? endedAt);
  return {
    code: child.exitCode,
    signal: signalNameOf(child.signalCode),
    armedForMs: endedAt - armedAt,
    said: lines.slice(1),
  };
}

describe("the alarm watchdog, against the kernel", () => {
  test("a process that arms 2 s and holds its main thread is ended by SIGALRM in under 3 s", async () => {
    const ended = await run("hold", { limitMs: TWO_SECONDS_MS, holdMs: HOLD_LONG_MS });
    expect(ended.signal).toBe("SIGALRM");
    expect(ended.said).toEqual([]);
    expect(ended.armedForMs).toBeGreaterThanOrEqual(TWO_SECONDS_MS - ONE_SECOND_MS / 2);
    expect(ended.armedForMs).toBeLessThan(DEAD_BY_MS);
  });

  test("a process that beats at a quarter of its 1 s limit lives past four limits, and ends by itself", async () => {
    const ended = await run("beat", { limitMs: ONE_SECOND_MS, holdMs: BEAT_FOR_MS });
    expect([ended.code, ended.signal]).toEqual([0, null]);
    expect(ended.said.at(-1)?.lived).toBe(true);
  });

  test("a process that disarms and then holds its main thread outlives its limit", async () => {
    const ended = await run("disarm-hold", { limitMs: ONE_SECOND_MS, holdMs: OUTLIVE_MS });
    expect([ended.code, ended.signal]).toEqual([0, null]);
  });

  test("a beat after the disarm arms nothing", async () => {
    const ended = await run("disarm-beat-hold", { limitMs: ONE_SECOND_MS, holdMs: OUTLIVE_MS });
    expect([ended.code, ended.signal]).toEqual([0, null]);
  });

  test("a child started while the alarm is armed carries none, and outlives the parent's limit", async () => {
    const ended = await run("child", { limitMs: ONE_SECOND_MS, holdMs: CHILD_SLEEP_MS });
    expect(ended.said[0]?.child).toEqual({ code: 0, signal: null });
    expect([ended.code, ended.signal]).toEqual([0, null]);
  });
});
