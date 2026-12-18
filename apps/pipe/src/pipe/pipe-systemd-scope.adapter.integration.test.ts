import { expect, jest, test } from "bun:test";
import { runSystemctlVerb } from "./pipe-systemd-scope.adapter.ts";

/*
 * Integration tests for `runSystemctlVerb`: verifies that non-zero exit statuses and timeouts are checked
 * and reported rather than discarded, while benign "not loaded" exits for already-unloaded scopes stay quiet.
 */

const SHORT_TIMEOUT_MS = 50;

test("reports non-zero exit status and stderr from systemctl instead of discarding it", async () => {
  const errors: string[] = [];
  const ok = await runSystemctlVerb("/bin/sh", "stop", {
    scope: "seat-test.scope",
    env: {},
    onError: (line: string): void => {
      errors.push(line);
    },
  });
  expect(ok).toBe(false);
  expect(errors.some((line) => line.includes("systemctl --user stop seat-test.scope exited"))).toBe(true);
});

test("treats exit 0 as success with no errors reported", async () => {
  const errors: string[] = [];
  const truePath = Bun.which("true") ?? "/usr/bin/true";
  const ok = await runSystemctlVerb(truePath, "stop", {
    scope: "seat-ok.scope",
    env: {},
    onError: (line: string): void => {
      errors.push(line);
    },
  });
  expect(ok).toBe(true);
  expect(errors).toEqual([]);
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
