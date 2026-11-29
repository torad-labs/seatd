import { expect, test } from "bun:test";
import type { SeatRow } from "@seatd/protocol/verb-results-roster";
import { CHILD_TASK_PREFIX, isPlainRecord, stringProperty } from "./pipe-child-seats.policy.ts";
import { type ChildSeatClient, createChildSeatWatcher } from "./pipe-child-seats.service.ts";
import { createStdoutRelay } from "./pipe-stdout-relay.service.ts";

/*
 * Behavior tests for surfacing `seatd` child seats into Claude Desktop's background subagent pane:
 * newline-safe stdout injection, child-seat discovery/progress/completion lifecycle, and `stop_task` -> `kill`.
 */

const LONG_POLL_MS = 60_000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function makeRow(overrides: Partial<SeatRow> & { readonly seat: string }): SeatRow {
  return {
    pid: 100,
    episodeLabel: undefined,
    hasExited: false,
    exitCode: undefined,
    signal: undefined,
    workDir: "/repo",
    group: undefined,
    activity: "working",
    work: undefined,
    isPipe: false,
    launchedAs: undefined,
    requester: undefined,
    ...overrides,
  };
}

function stopTaskLine(requestId: string, taskId: string): string {
  return JSON.stringify(
    Object.fromEntries([
      ["type", "control_request"],
      ["request_id", requestId],
      [
        "request",
        Object.fromEntries([
          ["subtype", "stop_task"],
          ["task_id", taskId],
        ]),
      ],
    ]),
  );
}

function createFakeSeatClient(getRows: () => readonly SeatRow[], killed: string[]): ChildSeatClient {
  return {
    listSeats: (): Promise<readonly SeatRow[]> => Promise.resolve(getRows()),
    killSeat: (seat: string): Promise<void> => {
      killed.push(seat);
      return Promise.resolve();
    },
  };
}

function parseEmittedFrames(emittedRaw: readonly string[]): readonly Record<string, unknown>[] {
  return emittedRaw
    .join("")
    .trim()
    .split("\n")
    .map((line): unknown => JSON.parse(line))
    .filter(isPlainRecord);
}

async function runChildSeatScenario(): Promise<{
  readonly frames: readonly Record<string, unknown>[];
  readonly killed: readonly string[];
  readonly hasInterceptedOwn: boolean;
  readonly hasInterceptedOther: boolean;
}> {
  let rows: readonly SeatRow[] = [
    makeRow({ seat: "desktop-parent", requester: "host" }),
    makeRow({ seat: "unrelated-seat", requester: "seat:someone-else" }),
    makeRow({
      seat: "codex-worker",
      requester: "seat:desktop-parent",
      activity: "working",
      work: "refactor",
    }),
  ];
  const killed: string[] = [];
  const emittedRaw: string[] = [];
  const stdout = createStdoutRelay(
    (bytes: Uint8Array): void => {
      emittedRaw.push(decoder.decode(bytes));
    },
    { initialSessionId: "sess-desktop-1" },
  );
  let seq = 0;
  const watcher = createChildSeatWatcher({
    source: {
      parentSeat: "desktop-parent",
      isDone: false,
      client: () => createFakeSeatClient(() => rows, killed),
    },
    stdout,
    pollMs: LONG_POLL_MS,
    uuid: () => {
      seq += 1;
      return `u-${seq}`;
    },
  });
  await watcher.pollOnce();
  rows = [
    makeRow({ seat: "codex-worker", requester: "seat:desktop-parent", activity: "idle", work: "done" }),
    makeRow({ seat: "claude-helper", requester: "seat:desktop-parent", activity: "working" }),
  ];
  await watcher.pollOnce();
  const hasInterceptedOwn = watcher.tryInterceptControl(
    stopTaskLine("stop-req-1", `${CHILD_TASK_PREFIX}claude-helper`),
  );
  const hasInterceptedOther = watcher.tryInterceptControl(stopTaskLine("r2", "other"));
  rows = [
    makeRow({
      seat: "codex-worker",
      requester: "seat:desktop-parent",
      hasExited: true,
      exitCode: 0,
      activity: "idle",
    }),
  ];
  await watcher.pollOnce();
  watcher.stop();
  return { frames: parseEmittedFrames(emittedRaw), killed, hasInterceptedOwn, hasInterceptedOther };
}

test("surfaces child seats as task_started, task_progress, task_notification and kills on stop_task", async () => {
  const { frames, killed, hasInterceptedOwn, hasInterceptedOther } = await runChildSeatScenario();
  expect(hasInterceptedOwn).toBe(true);
  expect(hasInterceptedOther).toBe(false);
  expect(
    frames.some(
      (frame) =>
        stringProperty(frame, "subtype") === "task_started" &&
        stringProperty(frame, "task_id") === "seatd:codex-worker",
    ),
  ).toBe(true);
  expect(
    frames.some(
      (frame) =>
        stringProperty(frame, "subtype") === "task_progress" &&
        stringProperty(frame, "task_id") === "seatd:codex-worker",
    ),
  ).toBe(true);
  expect(
    frames.some(
      (frame) =>
        stringProperty(frame, "subtype") === "task_notification" &&
        stringProperty(frame, "task_id") === "seatd:codex-worker" &&
        stringProperty(frame, "status") === "completed",
    ),
  ).toBe(true);
  expect(killed).toEqual(["claude-helper"]);
  expect(frames.some((frame) => stringProperty(frame, "type") === "control_response")).toBe(true);
  expect(JSON.stringify(frames)).not.toContain("unrelated-seat");
});

test("stdout relay learns session_id from child stream and inserts synthetic lines strictly at newline boundaries", async () => {
  const chunks: string[] = [];
  const relay = createStdoutRelay((bytes: Uint8Array): void => {
    chunks.push(decoder.decode(bytes));
  });
  async function* source(): AsyncGenerator<Uint8Array> {
    await Promise.resolve();
    yield encoder.encode('{"type":"system","subtype":"init","session_id":"learned-99"');
    relay.insertLine('{"type":"system","subtype":"injected"}');
    yield encoder.encode("}\n");
  }
  await relay.attach(source());
  expect(relay.sessionId()).toBe("learned-99");
  expect(chunks.join("")).toBe(
    '{"type":"system","subtype":"init","session_id":"learned-99"}\n{"type":"system","subtype":"injected"}\n',
  );
});
