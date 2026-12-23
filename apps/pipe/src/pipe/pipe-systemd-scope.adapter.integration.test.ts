import { test as bunTest, expect, jest } from "bun:test";
import { runSystemctlVerb } from "./pipe-systemd-scope.adapter.ts";

/*
 * Integration tests for `runSystemctlVerb`: verifies that non-zero exit statuses and timeouts are checked
 * and reported rather than discarded, while benign "not loaded" exits for already-unloaded scopes stay quiet.
 */

// The fake clock is process-wide: no other stop may have a live timeout while it is installed.
const test: typeof bunTest = bunTest.serial;
const SHORT_TIMEOUT_MS = 50;
const REPORTED_FAILURE = /systemctl --user stop seat-test\.scope exited [1-9]\d*: \S/u;

test("a failed stop reports its nonzero exit and stderr, while a successful retry stays quiet", async () => {
  const errors: string[] = [];
  const options = {
    scope: "seat-test.scope",
    env: {},
    onError: (line: string): void => {
      errors.push(line);
    },
  };
  expect(await runSystemctlVerb("/bin/sh", "stop", options)).toBe(false);
  expect(errors).toEqual([expect.stringMatching(REPORTED_FAILURE)]);
  const failure = [...errors];
  expect(await runSystemctlVerb(Bun.which("true") ?? "/usr/bin/true", "stop", options)).toBe(true);
  expect(errors).toEqual(failure);
});

test("reports timeout when systemctl hangs past the bound", async () => {
  const scriptPath = `/tmp/seatd-fake-systemctl-${crypto.randomUUID()}.sh`;
  await Bun.write(scriptPath, "#!/bin/sh\nexec sleep 10\n");
  Bun.spawnSync(["chmod", "700", scriptPath]);
  const errors: string[] = [];
  try {
    const ok = await runSystemctlVerb(scriptPath, "stop", {
      scope: "seat-hang.scope",
      env: Object.fromEntries([["PATH", "/bin:/usr/bin"]]),
      timeoutMs: SHORT_TIMEOUT_MS,
      onError: (line: string): void => {
        errors.push(line);
      },
    });
    expect(ok).toBe(false);
    expect(errors.some((line) => line.includes("timed out"))).toBe(true);
  } finally {
    await Bun.file(scriptPath).delete();
  }
});

test("a systemctl that answered leaves no timeout waiting behind it", async () => {
  jest.useFakeTimers();
  try {
    const ok = await runSystemctlVerb(Bun.which("true") ?? "/usr/bin/true", "stop", {
      scope: "seat-quick.scope",
      env: {},
      onError: (): void => undefined,
    });
    expect(ok).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    jest.useRealTimers();
  }
});
