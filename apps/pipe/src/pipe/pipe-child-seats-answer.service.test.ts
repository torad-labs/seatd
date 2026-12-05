import { expect, test } from "bun:test";
import { ok } from "@seatd/protocol/protocol-result";
import {
  drawerOf,
  ENDED_BY_SIGKILL,
  exitedWith,
  notifications,
  scene,
  TASK,
  UNREPORTED,
} from "./_pipe-child-seat-scene.ts";

/*
 * The daemon's answer to Desktop's Stop may carry the exit it saw, which is the only place the exit is told when the
 * seat is reaped the moment it ends. A task ends once on it, whether the roster tells of the same exit before or after,
 * and whether the row left the roster before the answer came.
 */

test("an exit the daemon saw when it answered ends the task though the row was reaped at once", async () => {
  const cases = [
    { name: "SIGKILL", exit: ENDED_BY_SIGKILL, status: "stopped", summary: "Seat stopped by signal 9" },
    {
      name: "a concurrent SIGTERM",
      exit: { exitCode: undefined, signal: 15 },
      status: "stopped",
      summary: "Seat stopped by signal 15",
    },
    {
      name: "a clean exit that beat the Stop",
      exit: { exitCode: 0, signal: undefined },
      status: "completed",
      summary: "Seat exited cleanly",
    },
    {
      name: "a failing exit",
      exit: { exitCode: 3, signal: undefined },
      status: "failed",
      summary: "Seat exited with code 3",
    },
  ];
  for (const { name, exit, status, summary } of cases) {
    const watched = scene(ok(exit));
    try {
      await watched.watcher.pollOnce();
      watched.rows.current = [];
      await watched.stop();
      await watched.watcher.pollOnce();
      await watched.watcher.pollOnce();
      const frames = watched.frames();
      expect({ name, ended: notifications(frames) }).toMatchObject({ name, ended: [{ status, summary }] });
      expect(notifications(frames)).toHaveLength(1);
      expect(drawerOf(frames)).toEqual([]);
      expect(frames.filter((frame) => frame.task_id === TASK && frame.summary === UNREPORTED)).toEqual([]);
    } finally {
      watched.watcher.stop();
    }
  }
});

test("a row that leaves before the answer keeps its task until the answer says how it ended, then ends it once", async () => {
  const watched = scene();
  try {
    await watched.watcher.pollOnce();
    const answered = watched.stop();
    watched.rows.current = [];
    await watched.watcher.pollOnce();
    expect(notifications(watched.frames())).toEqual([]);
    expect(drawerOf(watched.frames())).toMatchObject([Object.fromEntries([["task_id", TASK]])]);

    watched.answer(ok(ENDED_BY_SIGKILL));
    await answered;
    await watched.watcher.pollOnce();

    const frames = watched.frames();
    expect(notifications(frames)).toMatchObject([{ status: "stopped", summary: "Seat stopped by signal 9" }]);
    expect(frames.filter((frame) => frame.task_id === TASK && frame.summary === UNREPORTED)).toEqual([]);
    expect(drawerOf(frames)).toEqual([]);
  } finally {
    watched.watcher.stop();
  }
});

test("a row that leaves before an answer with no exit ends the task as unreported, once", async () => {
  const watched = scene();
  try {
    await watched.watcher.pollOnce();
    const answered = watched.stop();
    watched.rows.current = [];
    await watched.watcher.pollOnce();

    watched.answer(ok(undefined));
    await answered;
    await watched.watcher.pollOnce();
    await watched.watcher.pollOnce();

    const frames = watched.frames();
    expect(notifications(frames)).toEqual([]);
    expect(frames.filter((frame) => frame.task_id === TASK && frame.summary === UNREPORTED)).toHaveLength(1);
    expect(drawerOf(frames)).toEqual([]);
  } finally {
    watched.watcher.stop();
  }
});

test("an exit told by the roster and again by the answer ends the task once, whichever comes last", async () => {
  const watched = scene();
  try {
    await watched.watcher.pollOnce();
    const answered = watched.stop();
    watched.rows.current = [exitedWith({ signal: 9 })];
    await watched.watcher.pollOnce();
    expect(notifications(watched.frames())).toMatchObject([{ summary: "Seat stopped by signal 9" }]);

    watched.answer(ok(ENDED_BY_SIGKILL));
    await answered;
    watched.rows.current = [];
    await watched.watcher.pollOnce();

    expect(notifications(watched.frames())).toHaveLength(1);
  } finally {
    watched.watcher.stop();
  }
});

test("an exit told by the answer first and the roster after ends the task once", async () => {
  const watched = scene(ok(ENDED_BY_SIGKILL));
  try {
    await watched.watcher.pollOnce();
    await watched.stop();
    watched.rows.current = [exitedWith({ signal: 9 })];
    await watched.watcher.pollOnce();
    await watched.watcher.pollOnce();

    expect(notifications(watched.frames())).toHaveLength(1);
  } finally {
    watched.watcher.stop();
  }
});

test("an exit told by the answer is not undone by a roster that has not yet caught up with it", async () => {
  const watched = scene(ok(ENDED_BY_SIGKILL));
  try {
    await watched.watcher.pollOnce();
    await watched.stop();
    await watched.watcher.pollOnce();
    await watched.watcher.pollOnce();

    const frames = watched.frames();
    const starts = frames.filter((frame) => frame.subtype === "task_started" && frame.task_id === TASK);
    expect(starts).toHaveLength(1);
    expect(notifications(frames)).toHaveLength(1);
    expect(drawerOf(frames)).toEqual([]);

    watched.rows.current = [exitedWith({ signal: 9 })];
    await watched.watcher.pollOnce();
    watched.rows.current = [];
    await watched.watcher.pollOnce();
    expect(notifications(watched.frames())).toHaveLength(1);
  } finally {
    watched.watcher.stop();
  }
});
