import { describe, expect, test } from "bun:test";
import { helloCapabilities, PORT_CAPABILITIES } from "./capabilities.ts";
import type { JsonObject } from "./json-value.types.ts";
import { MAX_OUTPUT_LOG_PATH } from "./output-log-path.ts";
import { MAX_UNSET_ENV, SPAWN_OPTIONS_CAPABILITY } from "./spawn-options.ts";
import {
  parseSignalChannel,
  parseWaitFor,
  readSignalChannelResult,
  readWaitForResult,
  WAIT_FOR_CAPABILITY,
} from "./verb-channels.ts";
import { OUTPUT_LOG_CAPABILITY, parseLogOutput, readLogOutputResult } from "./verb-output-log.ts";
import { parseRespawn } from "./verb-respawn.ts";
import { readSeatInfoResult, SEAT_INFO_CAPABILITY } from "./verb-seat-info.ts";
import { readStyledScreenResult, STYLED_SCREEN_CAPABILITY } from "./verb-styled-screen.ts";
import { VERB_CAPABILITIES, verbSpecOf } from "./verbs.ts";
import { parseSpawn } from "./verbs-spawn-labels.ts";
import { MAX_WAIT_MS } from "./waits.ts";

const FRACTIONAL_MS = 1.5;
const ESC = "\u001b";
const DIM_HINT = `${ESC}[2mhint${ESC}[0m`;
const HASH = "beef";
const LONGEST_CHANNEL = 128;
const TIMEOUT_MS = 5000;
const NOT_A_PATH = 7;
const KIBIBYTE = 1024;
/** A respawn's whole environment, its keys as a process sees them. */
const RESPAWN_ENV: Readonly<Record<string, string>> = Object.fromEntries([["HOME", "/home/a"]]);

/** A seatInfo reply as the daemon sends it for a live seat, every field present. */
const LIVE_INFO = {
  seat: "builder-a",
  state: "live" as const,
  pid: 4242,
  exitCode: null,
  signal: null,
  viewers: 2,
  foreground: { pid: 4250, command: "vim" },
  remainsOnExit: true,
  outputLog: "/tmp/builder-a.log",
};

describe("the seat tools' capabilities (19-contracts.md section 3.1)", () => {
  test("each is offered after every earlier capability, in the order a client's switch needs them", () => {
    const capabilities = helloCapabilities(VERB_CAPABILITIES);
    const first = capabilities.indexOf("workspaces") + 1;
    const expected = [
      STYLED_SCREEN_CAPABILITY,
      SEAT_INFO_CAPABILITY,
      WAIT_FOR_CAPABILITY,
      OUTPUT_LOG_CAPABILITY,
      SPAWN_OPTIONS_CAPABILITY,
      "bounded-output-log",
      "spawn-grid",
      "spawn-detached",
      "seat-groups",
    ];
    expect(capabilities.slice(0, PORT_CAPABILITIES.length)).toEqual([...PORT_CAPABILITIES]);
    expect(capabilities.slice(first, first + expected.length)).toEqual(expected);
  });

  test("reading a seat is ordinary, a channel any principal's, and writing files or starting processes reserved", () => {
    expect(verbSpecOf("readStyledScreen")).toMatchObject({ verbClass: "ordinary", targetArgument: "seat" });
    expect(verbSpecOf("seatInfo")).toMatchObject({ verbClass: "ordinary", targetArgument: "seat" });
    expect(verbSpecOf("waitFor")).toMatchObject({ verbClass: "anyPrincipalSelf", targetArgument: undefined });
    expect(verbSpecOf("signalChannel")).toMatchObject({
      verbClass: "anyPrincipalSelf",
      targetArgument: undefined,
    });
    expect(verbSpecOf("logOutput")).toMatchObject({ verbClass: "reserved", targetArgument: "seat" });
    expect(verbSpecOf("respawn")).toMatchObject({ verbClass: "reserved", targetArgument: "seat" });
  });
});

describe("readStyledScreen and seatInfo replies", () => {
  test("a styled screen carries its SGR text and the plain frame's hash", () => {
    expect(readStyledScreenResult({ text: DIM_HINT, hash: HASH, future: 1 })).toEqual({
      ok: true,
      value: { text: DIM_HINT, hash: HASH },
    });
    expect(readStyledScreenResult({ text: "x" }).ok).toBe(false);
  });

  test("seatInfo reads every field, a null as undefined, and refuses a reply missing one", () => {
    const { remainsOnExit, ...liveFields } = LIVE_INFO;
    expect(readSeatInfoResult(LIVE_INFO)).toEqual({
      ok: true,
      value: { ...liveFields, isRetainedOnExit: remainsOnExit, exitCode: undefined, signal: undefined },
    });
    const exited = {
      ...LIVE_INFO,
      state: "exited",
      pid: null,
      exitCode: 0,
      foreground: null,
      outputLog: null,
    };
    expect(readSeatInfoResult(exited)).toEqual({
      ok: true,
      value: {
        ...liveFields,
        state: "exited",
        isRetainedOnExit: remainsOnExit,
        exitCode: 0,
        pid: undefined,
        signal: undefined,
        foreground: undefined,
        outputLog: undefined,
      },
    });
    for (const key of Object.keys(LIVE_INFO)) {
      const missing: JsonObject = Object.fromEntries(
        Object.entries(LIVE_INFO).filter(([sent]) => sent !== key),
      );
      expect(readSeatInfoResult(missing).ok).toBe(false);
    }
  });

  test("a state a newer daemon adds reads as unknown, never as a failure", () => {
    const read = readSeatInfoResult({ ...LIVE_INFO, state: "paused" });
    expect(read.ok && read.value.state).toBe("unknown");
  });
});

describe("waitFor and signalChannel", () => {
  test("a channel is a short name of letters, digits and ._:-, and a wait's deadline is a waiting verb's, the idle lease when absent", () => {
    expect(parseWaitFor({ channel: "selection-ready" })).toEqual({
      ok: true,
      value: { channel: "selection-ready", timeoutMs: MAX_WAIT_MS },
    });
    expect(parseWaitFor({ channel: "case:42", timeoutMs: TIMEOUT_MS })).toEqual({
      ok: true,
      value: { channel: "case:42", timeoutMs: TIMEOUT_MS },
    });
    for (const timeoutMs of [-1, MAX_WAIT_MS + 1, FRACTIONAL_MS, "5s"]) {
      expect(parseWaitFor({ channel: "c", timeoutMs }).ok).toBe(false);
    }
    for (const channel of ["", "-lead", "a b", "x".repeat(LONGEST_CHANNEL + 1)]) {
      expect(parseSignalChannel({ channel }).ok).toBe(false);
    }
  });

  test("a wait answers whether it was signaled, and a signal how many waits it ended", () => {
    expect(readWaitForResult({ channel: "c", signaled: false })).toEqual({
      ok: true,
      value: { channel: "c", isSignaled: false },
    });
    expect(readSignalChannelResult({ channel: "c", woken: 0 })).toEqual({
      ok: true,
      value: { channel: "c", woken: 0 },
    });
    expect(readWaitForResult({ channel: "c" }).ok).toBe(false);
  });
});

describe("logOutput", () => {
  test("a byte bound is a nonnegative safe integer tied to an explicit output file", () => {
    const limits = [0, 1, KIBIBYTE];
    for (const limit of limits) {
      expect(
        parseSpawn({ seat: "a", provider: "/bin/sh", outputLog: "/tmp/a.log", outputLogMaxBytes: limit }),
      ).toMatchObject({
        ok: true,
        value: { outputLogMaxBytes: limit },
      });
      expect(parseLogOutput({ seat: "a", path: "/tmp/a.log", maxBytes: limit })).toMatchObject({
        ok: true,
        value: { maxBytes: limit },
      });
    }
    for (const limit of [-1, FRACTIONAL_MS, "5", Number.MAX_SAFE_INTEGER + 1]) {
      expect(
        parseSpawn({ seat: "a", provider: "/bin/sh", outputLog: "/tmp/a.log", outputLogMaxBytes: limit }).ok,
      ).toBe(false);
      expect(parseRespawn({ seat: "a", outputLog: "/tmp/a.log", outputLogMaxBytes: limit }).ok).toBe(false);
      expect(parseLogOutput({ seat: "a", path: "/tmp/a.log", maxBytes: limit }).ok).toBe(false);
    }
    expect(parseSpawn({ seat: "a", provider: "/bin/sh", outputLogMaxBytes: 0 }).ok).toBe(false);
    expect(parseLogOutput({ seat: "a", maxBytes: 0 }).ok).toBe(false);
  });
  test("names an absolute file, or stops the log when none is named", () => {
    expect(parseLogOutput({ seat: "a", path: "/tmp/a.log" })).toEqual({
      ok: true,
      value: { seat: "a", path: "/tmp/a.log" },
    });
    expect(parseLogOutput({ seat: "a" })).toEqual({ ok: true, value: { seat: "a", path: undefined } });
    for (const path of ["relative.log", "/tmp/a\u0000b", NOT_A_PATH, `/${"x".repeat(MAX_OUTPUT_LOG_PATH)}`]) {
      expect(parseLogOutput({ seat: "a", path }).ok).toBe(false);
    }
    expect(readLogOutputResult({ seat: "a", outputLog: null })).toEqual({
      ok: true,
      value: { seat: "a", outputLog: undefined },
    });
  });
});

describe("spawn's options and respawn", () => {
  test("spawn takes unsetEnv, remainOnExit and outputLog when sent, and leaves them out when not", () => {
    const spawned = parseSpawn({
      seat: "a",
      provider: "claude",
      unsetEnv: ["CLAUDE_CONFIG_DIR"],
      remainOnExit: true,
      outputLog: "/tmp/a.log",
    });
    expect(spawned.ok && spawned.value).toMatchObject({
      unsetEnv: ["CLAUDE_CONFIG_DIR"],
      shouldRemainOnExit: true,
      outputLog: "/tmp/a.log",
    });
    const plain = parseSpawn({ seat: "a", provider: "claude" });
    expect(plain.ok && Object.keys(plain.value)).not.toContain("unsetEnv");
    expect(plain.ok && plain.value.shouldRemainOnExit).toBeUndefined();
  });

  test("an option of the wrong shape refuses the spawn", () => {
    for (const bad of [
      { unsetEnv: "PATH" },
      { unsetEnv: ["1BAD"] },
      { unsetEnv: Array.from({ length: MAX_UNSET_ENV + 1 }, (_, index) => `V${index}`) },
      { remainOnExit: "yes" },
      { outputLog: "log.txt" },
    ]) {
      expect(parseSpawn({ seat: "a", provider: "claude", ...bad }).ok).toBe(false);
    }
  });

  test("respawn keeps what it does not name: argv, workDir and env are each optional, env replaces whole", () => {
    expect(parseRespawn({ seat: "a" })).toEqual({
      ok: true,
      value: { seat: "a", argv: undefined, workDir: undefined, env: undefined },
    });
    expect(
      parseRespawn({
        seat: "a",
        argv: ["claude", "--resume", "s1"],
        workDir: "/work",
        env: RESPAWN_ENV,
        unsetEnv: ["CLAUDE_CONFIG_DIR"],
      }),
    ).toEqual({
      ok: true,
      value: {
        seat: "a",
        argv: ["claude", "--resume", "s1"],
        workDir: "/work",
        env: RESPAWN_ENV,
        unsetEnv: ["CLAUDE_CONFIG_DIR"],
      },
    });
    for (const argv of [[], [""], ["claude", "a\u0000b"], "claude"]) {
      expect(parseRespawn({ seat: "a", argv }).ok).toBe(false);
    }
  });
});
