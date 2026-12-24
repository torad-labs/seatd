import { expect, test } from "bun:test";
import { err as errOf, ok } from "@seatd/protocol/protocol-result";
import { drawerOf, exitedWith, notifications, scene, TASK, UNREPORTED } from "./_pipe-child-seat-scene.ts";

/*
 * How a Desktop child task ends is read from the exit that was observed, in the roster or in the daemon's answer to
 * Desktop's Stop, and from nothing else. A delivered Stop is not an exit and does not say why one happened, so a
 * seat that is merely gone, or exited without a code or signal, is removed from the task list without a terminal
 * status.
 */

const UNDELIVERED = "the scope stop was not delivered";

test("a Stop with no exit seen, delivered or not, ends no task: the seat leaves the list unreported", async () => {
  for (const { name, answer, after, told } of [
    { name: "delivered, row gone", answer: ok(undefined), after: [], told: "success" },
    { name: "failed, row gone", answer: errOf(UNDELIVERED), after: [], told: "error" },
    { name: "failed, no code or signal", answer: errOf(UNDELIVERED), after: [exitedWith({})], told: "error" },
  ]) {
    const watched = scene(answer);
    try {
      await watched.watcher.pollOnce();
      await watched.stop();
      expect(notifications(watched.frames()), name).toEqual([]);
      expect(drawerOf(watched.frames()), name).toMatchObject([Object.fromEntries([["task_id", TASK]])]);

      watched.rows.current = after;
      await watched.watcher.pollOnce();
      const frames = watched.frames();
      expect(notifications(frames), name).toEqual([]);
      const answers = frames.filter((frame) => frame.type === "control_response");
      expect(answers, name).toMatchObject([{ response: { subtype: told } }]);
      expect(
        frames.findLast((frame) => frame.task_id === TASK),
        name,
      ).toMatchObject({ subtype: "task_progress", summary: UNREPORTED });
      expect(drawerOf(frames), name).toEqual([]);
    } finally {
      watched.watcher.stop();
    }
  }
});

test("without a Stop, only the roster's own exit evidence gives a terminal status", async () => {
  const cases = [
    { name: "exit 0", after: [exitedWith({ exitCode: 0 })], ended: ["completed"] },
    { name: "exit 3", after: [exitedWith({ exitCode: 3 })], ended: ["failed"] },
    { name: "signal 15", after: [exitedWith({ signal: 15 })], ended: ["stopped"] },
    { name: "no code or signal", after: [exitedWith({})], ended: [] },
    { name: "row gone", after: [], ended: [] },
  ];
  for (const { name, after, ended: expected } of cases) {
    const watched = scene();
    try {
      await watched.watcher.pollOnce();
      watched.rows.current = after;
      await watched.watcher.pollOnce();
      const ended = notifications(watched.frames()).map((frame) => frame.status);
      expect({ name, ended }).toEqual({ name, ended: expected });
      expect(drawerOf(watched.frames())).toEqual([]);
    } finally {
      watched.watcher.stop();
    }
  }
});

test("a delivered Stop claims no stop of an exit the roster reports as a clean one", async () => {
  const watched = scene(ok(undefined));
  try {
    await watched.watcher.pollOnce();
    await watched.stop();
    watched.rows.current = [exitedWith({ exitCode: 0 })];
    await watched.watcher.pollOnce();
    expect(notifications(watched.frames())).toMatchObject([
      { status: "completed", summary: "Seat exited cleanly" },
    ]);
  } finally {
    watched.watcher.stop();
  }
});
