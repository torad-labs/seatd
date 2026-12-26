import { expect, test } from "bun:test";
import { until } from "../session/_fake-terminal.ts";
import { startWorkspaceDaemon } from "./_workspace-daemon.ts";
import { closeViewer, openViewer, requestsOf, shows, streamingDaemon } from "./_workspace-viewer.ts";

/** Two of the one-second clock's ticks, and some slack: long enough for a polling viewer to read again. */
const QUIET_MS = 2500;
/** These tests wait out clock ticks, and a viewer without the stream never passes them. */
const TIMEOUT_MS = 30_000;

test(
  "a pane shows the activity the daemon announces, and the viewer stops reading status every second",
  async () => {
    using daemon = streamingDaemon(startWorkspaceDaemon());
    const viewer = await openViewer(daemon);
    try {
      await until(() => shows(viewer, "left | idle") && shows(viewer, "right | idle"), "first reads");
      await until(() => daemon.scopedStreams === 1, "the activity stream");
      daemon.publish({ event: "activity", seat: "left", activity: "waiting", seq: 1 });
      await until(() => shows(viewer, "left | waiting"), "the announced activity");
      const reads = requestsOf(daemon, "status");
      await Bun.sleep(QUIET_MS);
      expect(requestsOf(daemon, "status")).toBe(reads);
      expect(shows(viewer, "left | waiting")).toBe(true);
    } finally {
      await closeViewer(viewer);
    }
  },
  TIMEOUT_MS,
);

test(
  "a quiet seat the daemon assesses as unknown shows unknown, though the stream calls it working",
  async () => {
    using daemon = streamingDaemon(startWorkspaceDaemon());
    daemon.activities.set("left", "unknown");
    const viewer = await openViewer(daemon);
    try {
      await until(() => shows(viewer, "left | unknown") && shows(viewer, "right | idle"), "first reads");
      await until(() => daemon.scopedStreams === 1, "the activity stream");
      daemon.publish({ event: "output", seat: "left", activity: "working", seq: 1 });
      daemon.publish({ event: "activity", seat: "right", activity: "waiting", seq: 2 });
      await until(() => shows(viewer, "right | waiting"), "the events after left's output");
      expect(shows(viewer, "left | unknown")).toBe(true);
    } finally {
      await closeViewer(viewer);
    }
  },
  TIMEOUT_MS,
);

test(
  "a seat that starts working while the stream still calls it working shows working within the slower clock",
  async () => {
    using daemon = streamingDaemon(startWorkspaceDaemon());
    daemon.activities.set("left", "unknown");
    const viewer = await openViewer(daemon);
    try {
      await until(() => shows(viewer, "left | unknown"), "first reads");
      await until(() => daemon.scopedStreams === 1, "the activity stream");
      // Past the reads the stream's opening makes, so only the slower clock reads the seat again.
      await Bun.sleep(QUIET_MS);
      const reads = requestsOf(daemon, "status");
      // The daemon sends nothing here: its word for the seat was working and stays working.
      daemon.activities.set("left", "working");
      await until(() => shows(viewer, "left | working"), "the slower clock's read");
      expect(requestsOf(daemon, "status")).toBeGreaterThan(reads);
    } finally {
      await closeViewer(viewer);
    }
  },
  TIMEOUT_MS,
);

test(
  "a daemon without the activity stream still has each pane's status read every second",
  async () => {
    using daemon = startWorkspaceDaemon();
    daemon.activities.set("left", "idle");
    const viewer = await openViewer(daemon);
    try {
      await until(() => shows(viewer, "left | idle") && shows(viewer, "right | unknown"), "status reads");
      const reads = requestsOf(daemon, "status");
      daemon.activities.set("right", "waiting");
      await until(() => shows(viewer, "right | waiting"), "the next second's read");
      expect(requestsOf(daemon, "status")).toBeGreaterThan(reads);
      expect(requestsOf(daemon, "subscribeEvents")).toBe(0);
    } finally {
      await closeViewer(viewer);
    }
  },
  TIMEOUT_MS,
);

test(
  "after the daemon reports dropped activity events, the viewer reads every pane's status again",
  async () => {
    using daemon = streamingDaemon(startWorkspaceDaemon());
    const viewer = await openViewer(daemon);
    try {
      await until(() => shows(viewer, "left | idle") && shows(viewer, "right | idle"), "first reads");
      await until(() => daemon.scopedStreams === 1, "the activity stream");
      daemon.activities.set("left", "waiting");
      daemon.publish({ event: "diverged", seat: "right", activity: "idle", seq: 2 });
      await until(() => shows(viewer, "left | waiting"), "the re-read after the loss");
      expect(shows(viewer, "right | idle")).toBe(true);
    } finally {
      await closeViewer(viewer);
    }
  },
  TIMEOUT_MS,
);

test(
  "an activity event heard while a status read is in flight outlives that read's older answer",
  async () => {
    using daemon = streamingDaemon(startWorkspaceDaemon());
    daemon.state.shouldHoldStatuses = true;
    const viewer = await openViewer(daemon);
    try {
      await until(() => daemon.scopedStreams === 1 && daemon.heldStatuses.length > 0, "a read in flight");
      daemon.publish({ event: "activity", seat: "left", activity: "waiting", seq: 1 });
      await until(() => shows(viewer, "left | waiting"), "the announced activity");
      daemon.releaseStatuses();
      await until(() => shows(viewer, "right | idle"), "the held reads answered");
      expect(shows(viewer, "left | waiting")).toBe(true);
    } finally {
      await closeViewer(viewer);
    }
  },
  TIMEOUT_MS,
);

test(
  "a busy pane whose status loses its activity stays unknown while the next read is awaited",
  async () => {
    using daemon = streamingDaemon(startWorkspaceDaemon(), "working");
    const viewer = await openViewer(daemon);
    try {
      await until(() => shows(viewer, "left | working") && shows(viewer, "right | working"), "first reads");
      await until(() => daemon.scopedStreams === 1, "the activity stream");
      // Past the reads the stream's opening makes, so the viewer holds left's word before its status loses it.
      await Bun.sleep(QUIET_MS);
      daemon.activities.delete("left");
      await until(() => shows(viewer, "left | unknown"), "the read without activity");
      daemon.state.shouldHoldStatuses = true;
      await until(() => daemon.heldStatuses.length > 1, "the next tick's reads");
      daemon.publish({ event: "activity", seat: "right", activity: "waiting", seq: 1 });
      await until(() => shows(viewer, "right | waiting"), "a frame drawn after that tick");
      expect(shows(viewer, "left | unknown")).toBe(true);
    } finally {
      await closeViewer(viewer);
    }
  },
  TIMEOUT_MS,
);
