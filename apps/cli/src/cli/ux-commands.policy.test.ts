import { describe, expect, test } from "bun:test";
import { parseCommandLine } from "./command-line.policy.ts";
import { judgeProfiles } from "./doctor-profiles.policy.ts";
import { parseDurationMs } from "./duration.policy.ts";

const CWD = "/work/project";
const ENV_SIGIL = "$";

describe("human duration parsing", () => {
  test("parses milliseconds, seconds, minutes, hours, and bare numbers", () => {
    expect(parseDurationMs("500", "--timeout")).toEqual({ ok: true, value: 500 });
    expect(parseDurationMs("250ms", "--timeout")).toEqual({ ok: true, value: 250 });
    expect(parseDurationMs("30s", "--timeout")).toEqual({ ok: true, value: 30_000 });
    expect(parseDurationMs("5m", "--timeout")).toEqual({ ok: true, value: 300_000 });
    expect(parseDurationMs("1h", "--timeout")).toEqual({ ok: true, value: 3_600_000 });
  });

  test("refuses zero, negative, malformed, or >24h durations", () => {
    expect(parseDurationMs("0s", "--timeout").ok).toBe(false);
    expect(parseDurationMs("-5s", "--timeout").ok).toBe(false);
    expect(parseDurationMs("25h", "--timeout").ok).toBe(false);
    expect(parseDurationMs("soon", "--timeout").ok).toBe(false);
  });
});

describe("wait command parsing", () => {
  test("defaults --until to idle, waiting, and dead, and normalizes exited to dead", () => {
    const defaultLine = parseCommandLine({ argv: ["wait", "builder-a"], cwd: CWD });
    expect(defaultLine).toMatchObject({
      kind: "run",
      command: { name: "wait", seat: "builder-a", until: ["idle", "waiting", "dead"], timeoutMs: undefined },
    });

    const customLine = parseCommandLine({
      argv: ["wait", "builder-a", "--until", "waiting,exited", "--timeout", "2m"],
      cwd: CWD,
    });
    expect(customLine).toMatchObject({
      kind: "run",
      command: { name: "wait", seat: "builder-a", until: ["waiting", "dead"], timeoutMs: 120_000 },
    });
  });

  test("refuses unknown --until states", () => {
    expect(parseCommandLine({ argv: ["wait", "builder-a", "--until", "sleeping"], cwd: CWD })).toMatchObject({
      kind: "usage",
      command: "wait",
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
  test("preserves JSON-stdin mode when given no operands or flags", () => {
    for (const verb of ["logOutput", "waitFor", "signalChannel"] as const) {
      const parsed = parseCommandLine({ argv: [verb], cwd: CWD });
      expect(parsed).toEqual({
        kind: "run",
        options: { isJson: false, root: undefined, color: "auto" },
        command: { name: verb },
      });
    }
  });

  test("builds inline requests when operands and flags are supplied", () => {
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

/** What doctor makes of `text` as `<root>/harness-profiles.json`, with no profiles variable set. */
function judgedFile(text: string): ReturnType<typeof judgeProfiles> {
  return judgeProfiles({ env: {}, file: { path: "/root/harness-profiles.json", text } });
}

describe("doctor harness-profiles.json validation", () => {
  test("accepts valid declarative profiles and flags malformed JSON or sessionFiles templates", () => {
    const valid = judgedFile(
      JSON.stringify([
        {
          provider: "goose",
          executable: "goose",
          transcripts: {
            format: "sessionFiles",
            path: `${ENV_SIGIL}{GOOSE_HOME:-~/.goose}/sessions/{session}.jsonl`,
          },
        },
      ]),
    );
    expect(valid).toEqual({
      ok: true,
      value: "built-in profiles, and 1 configured profile(s) in /root/harness-profiles.json",
    });
    expect(judgedFile("{not-json")).toMatchObject({ ok: false });
    expect(
      judgedFile(
        JSON.stringify([
          {
            provider: "goose",
            executable: "goose",
            transcripts: { format: "sessionFiles", path: "~/.goose/static.jsonl" },
          },
        ]),
      ),
    ).toMatchObject({ ok: false });
  });
});
