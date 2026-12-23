import { describe, expect, test } from "bun:test";
import { createProtocolRecorder, recordFilePathOf } from "./pipe-protocol-recorder.policy.ts";

/*
 * Behavior tests for `seatd-pipe --record <dir>` pure framing and serialization: chunk splitting,
 * direction isolation, CLI session id learning, non-JSON line preservation, and passive error isolation.
 */

const START_MS = 1_764_000_000_000;
const STEP_MS = 25;
const HOST_SESSION = "local_11111111-2222-3333-4444-555555555555";
const encoder = new TextEncoder();

function encode(text: string): Uint8Array {
  return encoder.encode(text);
}

function wire(entries: readonly (readonly [string, unknown])[]): Record<string, unknown> {
  return Object.fromEntries(entries);
}

describe("protocol recording file paths", () => {
  test("places each seat NDJSON file under the recording folder with unsafe characters sanitized", () => {
    expect(recordFilePathOf("/tmp/proto/", "seatd-dev-desktop")).toBe("/tmp/proto/seatd-dev-desktop.jsonl");
    expect(recordFilePathOf("/tmp/proto", "../weird/seat")).toBe("/tmp/proto/.._weird_seat.jsonl");
    expect(recordFilePathOf("/tmp/proto", "..")).toBe("/tmp/proto/seat.jsonl");
  });
});

describe("protocol recording framing", () => {
  test("independent streams share the learned session id, including raw CRLF and an unterminated last line", () => {
    let clock: number = START_MS;
    const written: { readonly filePath: string; readonly line: string }[] = [];
    const recorder = createProtocolRecorder({
      recordDir: "/tmp/captures",
      seat: "seatd-dev-claude",
      hostSession: HOST_SESSION,
      initialCliSessionId: "resumed-99",
      now: (): number => {
        const current = clock;
        clock += STEP_MS;
        return current;
      },
      writeLine: (filePath: string, line: string): void => {
        written.push({ filePath, line });
      },
    });

    recorder.observe("app->cli", encode('{"type":"control_request","request_id":"req-1",'));
    recorder.observe("cli->app", encode("not json line\r\n"));
    recorder.observe("cli->app", encode('{"type":"system","subtype":"init","session_id":"cli-sess-42"}\n'));
    recorder.observe("app->cli", encode('"request":{"subtype":"initialize"}}'));
    expect(written).toHaveLength(2);
    recorder.flush();

    const metadata = { seat: "seatd-dev-claude", hostSession: HOST_SESSION };
    const learned = { ...metadata, cliSessionId: "cli-sess-42" };
    expect(new Set(written.map((record) => record.filePath))).toEqual(
      new Set(["/tmp/captures/seatd-dev-claude.jsonl"]),
    );
    expect(written.map((record) => JSON.parse(record.line))).toEqual([
      {
        ...metadata,
        ts: new Date(START_MS).toISOString(),
        dir: "cli->app",
        cliSessionId: "resumed-99",
        raw: "not json line",
      },
      {
        ...learned,
        ts: new Date(START_MS + STEP_MS).toISOString(),
        dir: "cli->app",
        frame: wire([
          ["type", "system"],
          ["subtype", "init"],
          ["session_id", "cli-sess-42"],
        ]),
      },
      {
        ...learned,
        ts: new Date(START_MS + STEP_MS * 2).toISOString(),
        dir: "app->cli",
        frame: wire([
          ["type", "control_request"],
          ["request_id", "req-1"],
          ["request", { subtype: "initialize" }],
        ]),
      },
    ]);
  });
});

describe("protocol recording edge cases", () => {
  test("never throws into the relay if writing the recording fails", () => {
    const recorder = createProtocolRecorder({
      recordDir: "/readonly",
      seat: "desk",
      hostSession: undefined,
      initialCliSessionId: undefined,
      now: (): number => START_MS,
      writeLine: (): void => {
        throw new Error("ENOSPC");
      },
    });

    expect(() => {
      recorder.observe("app->cli", encode('{"type":"keep_alive"}\n'));
      recorder.flush();
    }).not.toThrow();
  });
});
