import { describe, expect, test } from "bun:test";
import { parseCommandLine } from "./command-line.policy.ts";
import { parseDurationMs } from "./duration.policy.ts";

const CWD = "/work/project";

describe("human duration parsing", () => {
  test("equivalent units normalize to the same value throughout the inclusive 1ms–24h range", () => {
    const hour = { ok: true, value: 3_600_000 } as const;
    for (const text of ["3600000", "3600000ms", "3600s", "60m", "1h"]) {
      expect(parseDurationMs(text, "--timeout"), text).toEqual(hour);
    }
    expect(parseDurationMs("1ms", "--timeout")).toEqual({ ok: true, value: 1 });
    expect(parseDurationMs("24h", "--timeout")).toEqual({ ok: true, value: 86_400_000 });
    const rangeError = { ok: false, error: "--timeout must be between 1ms and 24h" } as const;
    expect(parseDurationMs("0s", "--timeout")).toEqual(rangeError);
    expect(parseDurationMs("86400001", "--timeout")).toEqual(rangeError);
    expect(parseDurationMs("25h", "--timeout")).toEqual(rangeError);
    expect(parseDurationMs("-5s", "--timeout").ok).toBe(false);
    expect(parseDurationMs("soon", "--timeout").ok).toBe(false);
  });
});

describe("wait command parsing", () => {
  test("--until defaults to idle, waiting and dead, normalizes aliases and rejects bad states before timeouts", () => {
    const defaultLine = parseCommandLine({ argv: ["wait", "builder-a"], cwd: CWD });
    expect(defaultLine).toMatchObject({
      kind: "run",
      command: { name: "wait", seat: "builder-a", until: ["idle", "waiting", "dead"], timeoutMs: undefined },
    });

    const customLine = parseCommandLine({
      argv: ["wait", "builder-a", "--until", "waiting,exited,dead", "--timeout", "2m"],
      cwd: CWD,
    });
    expect(customLine).toMatchObject({
      kind: "run",
      command: { name: "wait", seat: "builder-a", until: ["waiting", "dead"], timeoutMs: 120_000 },
    });
    expect(
      parseCommandLine({
        argv: ["wait", "builder-a", "--until", "waiting,sleeping", "--timeout", "never"],
        cwd: CWD,
      }),
    ).toMatchObject({
      kind: "usage",
      command: "wait",
      reason: "--until states must be drawn from idle, waiting, working, dead (or exited), silent",
    });
  });

  test("wait --capacity names no seat, and takes a timeout as wait does", () => {
    expect(parseCommandLine({ argv: ["wait", "--capacity"], cwd: CWD })).toMatchObject({
      kind: "run",
      command: { name: "wait", isCapacity: true, timeoutMs: undefined },
    });
    expect(parseCommandLine({ argv: ["wait", "--capacity", "--timeout", "10m"], cwd: CWD })).toMatchObject({
      kind: "run",
      command: { name: "wait", isCapacity: true, timeoutMs: 600_000 },
    });
  });

  test("a seat wait still needs one seat, and wait --capacity refuses a seat or states", () => {
    for (const [argv, reason] of [
      [["wait"], "missing <seat>"],
      [["wait", "a", "b"], "unexpected argument b"],
      [["wait", "--capacity", "a"], "unexpected argument a; wait --capacity names no seat"],
      [
        ["wait", "--capacity", "--until", "idle"],
        "--until and --silent-for wait on a seat; wait --capacity waits for a slot",
      ],
    ] as const) {
      expect(parseCommandLine({ argv: [...argv], cwd: CWD })).toMatchObject({ kind: "usage", reason });
    }
  });
});

describe("inline flags on logOutput, waitFor, and signalChannel", () => {
  test("only replaces JSON stdin with an inline request when operands or flags are supplied", () => {
    for (const name of ["logOutput", "waitFor", "signalChannel"] as const) {
      expect(parseCommandLine({ argv: [name], cwd: CWD }), name).toEqual({
        kind: "run",
        options: { isJson: false, root: undefined, color: "auto" },
        command: { name },
      });
    }
    expect(
      parseCommandLine({
        argv: ["logOutput", "builder-a", "./logs/out.log", "--max-bytes", "8192"],
        cwd: CWD,
      }),
    ).toMatchObject({
      kind: "run",
      command: {
        name: "logOutput",
        inlineArgs: { seat: "builder-a", path: "/work/project/logs/out.log", maxBytes: 8192 },
      },
    });
    expect(parseCommandLine({ argv: ["logOutput", "builder-a", "--off"], cwd: CWD })).toMatchObject({
      kind: "run",
      command: { name: "logOutput", inlineArgs: { seat: "builder-a" } },
    });
    expect(parseCommandLine({ argv: ["waitFor", "ready-ch", "--timeout", "15s"], cwd: CWD })).toMatchObject({
      kind: "run",
      command: { name: "waitFor", inlineArgs: { channel: "ready-ch", timeoutMs: 15_000 } },
    });
    expect(parseCommandLine({ argv: ["signalChannel", "ready-ch"], cwd: CWD })).toMatchObject({
      kind: "run",
      command: { name: "signalChannel", inlineArgs: { channel: "ready-ch" } },
    });
  });
});
