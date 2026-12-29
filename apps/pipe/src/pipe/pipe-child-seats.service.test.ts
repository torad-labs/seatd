import { expect, test } from "bun:test";
import { err as errOf, ok, type Result } from "@seatd/protocol/protocol-result";
import type { ObservedExit } from "@seatd/protocol/verb-kill-episode";
import type { SeatRow } from "@seatd/protocol/verb-results-roster";
import { isJsonRecord, stringField } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import {
  createFakeSeatClient,
  makeRow,
  parseEmittedFrames,
  stopTaskLine,
} from "./_pipe-child-seat-fixtures.ts";
import { CHILD_TASK_PREFIX } from "./pipe-child-seats.policy.ts";
import { createChildSeatWatcher } from "./pipe-child-seats.service.ts";
import { createStdoutRelay, type StdoutRelay } from "./pipe-stdout-relay.service.ts";

/*
 * Behavior tests for surfacing `seatd` child seats into Claude Desktop's background subagent pane:
 * newline-safe stdout injection, child-seat discovery/progress/completion lifecycle, and `stop_task` -> `killEpisode`.
 */

const LONG_POLL_MS = 60_000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function recordingRelay(
  sessionId: string,
  replies = 1,
): {
  stdout: StdoutRelay;
  emitted: string[];
  acknowledged: Promise<void>;
} {
  const emitted: string[] = [];
  let pending = replies;
  const acknowledgment = Promise.withResolvers<void>();
  const relay = createStdoutRelay((bytes: Uint8Array): void => {
    const chunk = decoder.decode(bytes);
    emitted.push(chunk);
    if (chunk.includes("control_response")) {
      pending -= 1;
      if (pending === 0) {
        acknowledgment.resolve();
      }
    }
  });
  const stdout = { ...relay, sessionId: (): string => sessionId };
  return { stdout, emitted, acknowledged: acknowledgment.promise };
}

function watcherWithRefusal(
  client: ReturnType<typeof createFakeSeatClient>,
  stdout: StdoutRelay,
  errors: string[],
): ReturnType<typeof createChildSeatWatcher> {
  return createChildSeatWatcher({
    source: {
      parentSeat: "desktop-parent",
      isDone: false,
      client: () => ({
        ...client,
        killEpisode: (id: string): Promise<Result<ObservedExit | undefined, string>> => {
          if (id === "seat_52") {
            return Promise.resolve(errOf("permission denied"));
          }
          return client.killEpisode(id);
        },
      }),
    },
    stdout,
    pollMs: LONG_POLL_MS,
    onError: (line: string): void => {
      errors.push(line);
    },
  });
}

test("a refused Stop leaves its child visible, and an acknowledged Stop alone does not end a sibling", async () => {
  const requester = "seat:desktop-parent";
  const worker = makeRow({ seat: "codex-worker", requester, work: "refactor" });
  const sticky = makeRow({ seat: "sticky-worker", id: "seat_52", requester, work: "step 1" });
  let rows: readonly SeatRow[] = [
    makeRow({ seat: "desktop-parent", requester: "host" }),
    makeRow({ seat: "unrelated-seat", requester: "seat:someone-else" }),
    worker,
    sticky,
  ];
  const killed: string[] = [];
  const errors: string[] = [];
  const { stdout, emitted, acknowledged } = recordingRelay("sess-desktop-1", 2);
  const client = createFakeSeatClient(() => rows, killed);
  const watcher = watcherWithRefusal(client, stdout, errors);
  try {
    await watcher.pollOnce();
    const idle = { ...worker, activity: "idle", work: "done" } as const;
    rows = [idle, sticky, makeRow({ seat: "claude-helper", id: "seat_41", requester })];
    await watcher.pollOnce();
    const stop = (id: string, name: string): boolean =>
      watcher.tryInterceptControl(stopTaskLine(id, `${CHILD_TASK_PREFIX}${name}`));
    expect(stop("stop-fail-1", "episode:seat_52")).toBe(true);
    expect(stop("stop-req-1", "episode:seat_41")).toBe(true);
    expect(watcher.tryInterceptControl(stopTaskLine("r2", "other"))).toBe(false);
    await acknowledged;
    await watcher.pollOnce();
    const beforeExit = parseEmittedFrames(emitted);
    expect(beforeExit.some((frame) => frame.subtype === "task_notification")).toBe(false);
    expect(
      beforeExit.findLast((frame) => frame.subtype === "background_tasks_changed")?.tasks,
    ).toContainEqual(expect.objectContaining(Object.fromEntries([["task_id", "seatd:episode:seat_41"]])));
    rows = [
      { ...idle, hasExited: true, exitCode: 0 },
      { ...sticky, work: "step 2" },
    ];
    await watcher.pollOnce();
  } finally {
    watcher.stop();
  }

  const frames = parseEmittedFrames(emitted);
  expect(killed).toEqual(["seat_41"]);
  expect(errors).toEqual([expect.stringContaining("seat_52: permission denied")]);
  expect(JSON.stringify(frames)).not.toContain("unrelated-seat");
  const responses = responsesOf(frames);
  expect(responses).toHaveLength(2);
  expect(responses).toContainEqual(["stop-fail-1", "error"]);
  expect(responses).toContainEqual(["stop-req-1", "success"]);
  expect(taskEvents(frames, worker.seat)).toEqual(["task_started", "task_progress", "completed"]);
  expect(taskEvents(frames, "episode:seat_52")).toEqual(["task_started", "task_progress"]);
  expect(taskEvents(frames, "episode:seat_41")).toEqual(["task_started", "task_progress"]);
});

function responsesOf(frames: readonly Record<string, unknown>[]): readonly unknown[][] {
  return frames
    .filter((frame) => frame.type === "control_response")
    .map((frame) => frame.response)
    .filter(isJsonRecord)
    .map((reply) => [reply.request_id, reply.subtype]);
}

function taskEvents(frames: readonly JsonRecord[], seat: string): readonly (string | undefined)[] {
  return frames
    .filter((frame) => frame.task_id === `seatd:${seat}`)
    .map((frame) => {
      if (frame.subtype === "task_notification") {
        return stringField(frame, "status");
      }
      return stringField(frame, "subtype");
    });
}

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

test("a stale child task cannot stop the next episode under its name, or an unbound row", async () => {
  const killed: string[] = [];
  let rows = [makeRow({ seat: "worker", id: "seat_11", requester: "seat:parent" })];
  const frames: string[] = [];
  const watcher = createChildSeatWatcher({
    source: { parentSeat: "parent", isDone: false, client: () => createFakeSeatClient(() => rows, killed) },
    stdout: {
      ...createStdoutRelay((bytes: Uint8Array): void => {
        frames.push(decoder.decode(bytes));
      }),
      sessionId: (): string => "session",
    },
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
