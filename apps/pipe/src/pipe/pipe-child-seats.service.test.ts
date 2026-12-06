import { expect, test } from "bun:test";
import { err as errOf, ok, type Result } from "@seatd/protocol/protocol-result";
import type { ObservedExit } from "@seatd/protocol/verb-kill-episode";
import type { SeatRow } from "@seatd/protocol/verb-results-roster";
import {
  createFakeSeatClient,
  makeRow,
  parseEmittedFrames,
  stopTaskLine,
} from "./_pipe-child-seat-fixtures.ts";
import { CHILD_TASK_PREFIX, isPlainRecord, stringProperty } from "./pipe-child-seats.policy.ts";
import { createChildSeatWatcher } from "./pipe-child-seats.service.ts";
import { createStdoutRelay, type StdoutRelay } from "./pipe-stdout-relay.service.ts";

/*
 * Behavior tests for surfacing `seatd` child seats into Claude Desktop's background subagent pane:
 * newline-safe stdout injection, child-seat discovery/progress/completion lifecycle, and `stop_task` -> `kill`.
 */

const LONG_POLL_MS = 60_000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function recordingRelay(sessionId: string): {
  stdout: StdoutRelay;
  emitted: string[];
  acknowledged: Promise<void>;
} {
  const emitted: string[] = [];
  const acknowledgment = Promise.withResolvers<void>();
  const stdout = createStdoutRelay(
    (bytes: Uint8Array): void => {
      const chunk = decoder.decode(bytes);
      emitted.push(chunk);
      if (chunk.includes("control_response")) {
        acknowledgment.resolve();
      }
    },
    { initialSessionId: sessionId },
  );
  return { stdout, emitted, acknowledged: acknowledgment.promise };
}

async function runChildSeatScenario(): Promise<{
  readonly frames: readonly Record<string, unknown>[];
  readonly beforeExit: readonly Record<string, unknown>[];
  readonly killed: readonly string[];
  readonly hasInterceptedOwn: boolean;
  readonly hasInterceptedOther: boolean;
}> {
  const worker = makeRow({ seat: "codex-worker", requester: "seat:desktop-parent", work: "refactor" });
  let rows: readonly SeatRow[] = [
    makeRow({ seat: "desktop-parent", requester: "host" }),
    makeRow({ seat: "unrelated-seat", requester: "seat:someone-else" }),
    worker,
  ];
  const killed: string[] = [];
  const { stdout, emitted, acknowledged } = recordingRelay("sess-desktop-1");
  const watcher = createChildSeatWatcher({
    source: {
      parentSeat: "desktop-parent",
      isDone: false,
      client: () => createFakeSeatClient(() => rows, killed),
    },
    stdout,
    pollMs: LONG_POLL_MS,
  });
  await watcher.pollOnce();
  rows = [
    { ...worker, activity: "idle", work: "done" },
    makeRow({ seat: "claude-helper", id: "seat_41", requester: "seat:desktop-parent", activity: "working" }),
  ];
  await watcher.pollOnce();
  const hasInterceptedOwn = watcher.tryInterceptControl(
    stopTaskLine("stop-req-1", `${CHILD_TASK_PREFIX}episode:seat_41`),
  );
  const hasInterceptedOther = watcher.tryInterceptControl(stopTaskLine("r2", "other"));
  await acknowledged;
  await watcher.pollOnce();
  const beforeExit = parseEmittedFrames(emitted);
  rows = [{ ...worker, hasExited: true, exitCode: 0, activity: "idle" }];
  await watcher.pollOnce();
  watcher.stop();
  return {
    frames: parseEmittedFrames(emitted),
    beforeExit,
    killed,
    hasInterceptedOwn,
    hasInterceptedOther,
  };
}

test("surfaces child seats as task_started, task_progress, task_notification and kills on stop_task", async () => {
  const { frames, beforeExit, killed, hasInterceptedOwn, hasInterceptedOther } = await runChildSeatScenario();
  expect(beforeExit.some((frame) => frame.subtype === "task_notification")).toBe(false);
  expect(beforeExit.findLast((frame) => frame.subtype === "background_tasks_changed")?.tasks).toContainEqual(
    expect.objectContaining(Object.fromEntries([["task_id", "seatd:episode:seat_41"]])),
  );
  expect(hasInterceptedOwn).toBe(true);
  expect(hasInterceptedOther).toBe(false);
  const workerFrames = frames.filter((frame) => frame.task_id === "seatd:codex-worker");
  expect(workerFrames.map((frame) => frame.subtype)).toEqual([
    "task_started",
    "task_progress",
    "task_notification",
  ]);
  expect(workerFrames.at(-1)?.status).toBe("completed");
  expect(
    frames.filter(
      (frame) => frame.subtype === "task_notification" && frame.task_id === "seatd:episode:seat_41",
    ),
  ).toEqual([]);
  expect(killed).toEqual(["seat_41"]);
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

async function runFailedStopScenario(): Promise<{
  readonly frames: readonly Record<string, unknown>[];
  readonly errors: readonly string[];
  readonly hasIntercepted: boolean;
}> {
  let rows: readonly SeatRow[] = [
    makeRow({
      seat: "sticky-worker",
      id: "seat_52",
      requester: "seat:desktop-parent",
      activity: "working",
      work: "step 1",
    }),
  ];
  const emittedRaw: string[] = [];
  const errors: string[] = [];
  const stdout = createStdoutRelay(
    (bytes: Uint8Array): void => {
      emittedRaw.push(decoder.decode(bytes));
    },
    { initialSessionId: "sess-desktop-2" },
  );
  const watcher = createChildSeatWatcher({
    source: {
      parentSeat: "desktop-parent",
      isDone: false,
      client: () => ({
        listSeats: (): Promise<readonly SeatRow[]> => Promise.resolve(rows),
        killEpisode: (): Promise<Result<ObservedExit | undefined, string>> =>
          Promise.resolve(errOf("permission denied")),
      }),
    },
    stdout,
    pollMs: LONG_POLL_MS,
    onError: (line: string): void => {
      errors.push(line);
    },
  });
  await watcher.pollOnce();
  const hasIntercepted = watcher.tryInterceptControl(
    stopTaskLine("stop-fail-1", `${CHILD_TASK_PREFIX}episode:seat_52`),
  );
  await Bun.sleep(2);
  rows = [
    makeRow({
      seat: "sticky-worker",
      id: "seat_52",
      requester: "seat:desktop-parent",
      activity: "working",
      work: "step 2",
    }),
  ];
  await watcher.pollOnce();
  watcher.stop();
  return { frames: parseEmittedFrames(emittedRaw), errors, hasIntercepted };
}

test("keeps a running child seat visible and reports an error when killEpisode fails on stop_task", async () => {
  const { frames, errors, hasIntercepted } = await runFailedStopScenario();
  expect(hasIntercepted).toBe(true);
  expect(errors.some((line) => line.includes("seat_52") && line.includes("permission denied"))).toBe(true);
  expect(
    frames.some((frame) => {
      const { response } = frame;
      return (
        stringProperty(frame, "type") === "control_response" &&
        isPlainRecord(response) &&
        stringProperty(response, "subtype") === "error" &&
        stringProperty(response, "request_id") === "stop-fail-1"
      );
    }),
  ).toBe(true);
  expect(
    frames.some(
      (frame) =>
        stringProperty(frame, "subtype") === "task_notification" &&
        stringProperty(frame, "status") === "stopped",
    ),
  ).toBe(false);
  expect(
    frames.some(
      (frame) =>
        stringProperty(frame, "subtype") === "task_progress" &&
        stringProperty(frame, "task_id") === "seatd:episode:seat_52",
    ),
  ).toBe(true);
});

test("a stale child task cannot stop the next episode under its name, or an unbound row", async () => {
  const killed: string[] = [];
  let rows = [makeRow({ seat: "worker", id: "seat_11", requester: "seat:parent" })];
  const frames: string[] = [];
  const watcher = createChildSeatWatcher({
    source: { parentSeat: "parent", isDone: false, client: () => createFakeSeatClient(() => rows, killed) },
    stdout: createStdoutRelay(
      (bytes: Uint8Array) => {
        frames.push(decoder.decode(bytes));
      },
      { initialSessionId: "session" },
    ),
    pollMs: LONG_POLL_MS,
  });
  try {
    await watcher.pollOnce();
    rows = [
      makeRow({ seat: "worker", id: "seat_12", requester: "seat:parent" }),
      makeRow({ seat: "legacy", requester: "seat:parent" }),
      makeRow({ seat: "episode/seat_12", requester: "seat:parent" }),
      makeRow({ seat: "seat_12", requester: "seat:parent" }),
    ];
    await watcher.pollOnce();
    const unbound = ["episode:seat_11", "worker", "legacy", "episode/seat_12", "seat_12", "episode:seat_999"];
    for (const key of unbound) {
      expect(watcher.tryInterceptControl(stopTaskLine(key, `seatd:${key}`))).toBe(true);
    }
    expect(killed).toEqual([]);
    expect(parseEmittedFrames(frames).filter((frame) => frame.type === "control_response")).toHaveLength(
      unbound.length,
    );
    expect(watcher.tryInterceptControl(stopTaskLine("current", "seatd:episode:seat_12"))).toBe(true);
    expect(killed).toEqual(["seat_12"]);
  } finally {
    watcher.stop();
  }
});

test("a late Stop acknowledgment does not hide the replacement episode in the drawer", async () => {
  let id = "seat_21";
  const delivery = Promise.withResolvers<Result<ObservedExit | undefined, string>>();
  const { stdout, emitted, acknowledged } = recordingRelay("session");
  const watcher = createChildSeatWatcher({
    source: {
      parentSeat: "parent",
      isDone: false,
      client: () => ({
        listSeats: () => Promise.resolve([makeRow({ seat: "child", id, requester: "seat:parent" })]),
        killEpisode: () => delivery.promise,
      }),
    },
    stdout,
    pollMs: LONG_POLL_MS,
  });
  try {
    await watcher.pollOnce();
    expect(watcher.tryInterceptControl(stopTaskLine("old", "seatd:episode:seat_21"))).toBe(true);
    id = "seat_22";
    await watcher.pollOnce();
    const whileAwaiting = parseEmittedFrames(emitted).findLast(
      (frame) => frame.subtype === "background_tasks_changed",
    );
    expect(whileAwaiting?.tasks).toContainEqual(
      expect.objectContaining(Object.fromEntries([["task_id", "seatd:episode:seat_22"]])),
    );
    delivery.resolve(ok(undefined));
    await acknowledged;
    await watcher.pollOnce();
    const frames = parseEmittedFrames(emitted);
    const drawer = frames.findLast((frame) => frame.subtype === "background_tasks_changed");
    expect(drawer?.tasks).toMatchObject([Object.fromEntries([["task_id", "seatd:episode:seat_22"]])]);
    expect(
      frames.filter(
        (frame) => frame.subtype === "task_notification" && frame.task_id === "seatd:episode:seat_22",
      ),
    ).toEqual([]);
  } finally {
    watcher.stop();
  }
});
